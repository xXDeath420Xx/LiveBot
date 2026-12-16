// Parakeet speech-to-text over HTTP, with the same small API as whisper.cpp's whisper-server, so
// utils/whisper-stt.js can use it like the whisper servers (ecosystem.whisper.config.cjs, port 8181):
//
//   GET  /           200 "ok" once the model is loaded
//   POST /inference  multipart form with `file` (a WAV); answers {"text": "..."}
//
// Audio is decoded from the request in memory and never written to disk. The model is loaded once per worker:
// `-c N` loads N copies so N phrases (several people talking) are transcribed at the same time.
// Parakeet TDT 0.6B v3 detects the language itself (25 European languages), so there is no language field.
// Build: services/parakeet-server/build.sh
#include "parakeet.h"
#include "common-whisper.h"
#include "httplib.h"

#include <cstdio>
#include <algorithm>
#include <cstdlib>
#include <cstring>
#include <condition_variable>
#include <mutex>
#include <string>
#include <vector>

static std::string json_escape(const std::string & s) {
    std::string out;
    out.reserve(s.size() + 8);
    for (unsigned char c : s) {
        switch (c) {
            case '"':  out += "\\\""; break;
            case '\\': out += "\\\\"; break;
            case '\n': out += "\\n";  break;
            case '\r': out += "\\r";  break;
            case '\t': out += "\\t";  break;
            default:
                if (c < 0x20) { char b[8]; snprintf(b, sizeof b, "\\u%04x", c); out += b; }
                else out += (char) c;
        }
    }
    return out;
}

static void quiet_log(enum ggml_log_level, const char *, void *) {}

int main(int argc, char ** argv) {
    std::string model, host = "127.0.0.1";
    int port = 8181, threads = 4, workers = 1;
    for (int i = 1; i < argc; i++) {
        std::string a = argv[i];
        auto next = [&]() -> std::string { if (i + 1 >= argc) { fprintf(stderr, "missing value for %s\n", a.c_str()); exit(1); } return argv[++i]; };
        if (a == "-m" || a == "--model") model = next();
        else if (a == "--host") host = next();
        else if (a == "--port") port = std::atoi(next().c_str());
        else if (a == "-t" || a == "--threads") threads = std::atoi(next().c_str());
        else if (a == "-c" || a == "--workers") workers = std::max(1, std::atoi(next().c_str()));
        else { fprintf(stderr, "usage: %s -m MODEL [--host 127.0.0.1] [--port 8181] [-t 4] [-c 1]\n", argv[0]); return 1; }
    }
    if (model.empty()) { fprintf(stderr, "a model is required (-m)\n"); return 1; }

    parakeet_log_set(quiet_log, nullptr);
    struct parakeet_context_params cparams = parakeet_context_default_params();
    cparams.use_gpu = false;
    std::vector<struct parakeet_context *> idle;
    for (int i = 0; i < workers; i++) {
        struct parakeet_context * ctx = parakeet_init_from_file_with_params(model.c_str(), cparams);
        if (!ctx) { fprintf(stderr, "failed to load %s\n", model.c_str()); return 1; }
        idle.push_back(ctx);
    }
    const std::vector<struct parakeet_context *> all = idle;
    fprintf(stderr, "parakeet-server: loaded %s, %d worker(s) x %d threads, listening on %s:%d\n", model.c_str(), workers, threads, host.c_str(), port);

    // A request borrows an idle context and gives it back; with none idle it waits.
    std::mutex pool;
    std::condition_variable freed;
    auto borrow = [&]() { std::unique_lock<std::mutex> lock(pool); freed.wait(lock, [&] { return !idle.empty(); }); auto * c = idle.back(); idle.pop_back(); return c; };
    auto give_back = [&](struct parakeet_context * c) { { std::lock_guard<std::mutex> lock(pool); idle.push_back(c); } freed.notify_one(); };

    httplib::Server svr;
    // Connection threads are cheap and an idle keep-alive connection holds one for seconds: with only 4, the
    // 4th of four people talking at once waited ~3 s for a thread although a worker was free (2026-12-16).
    svr.new_task_queue = [] { return new httplib::ThreadPool(32); };
    svr.set_keep_alive_timeout(2);
    svr.Get("/", [](const httplib::Request &, httplib::Response & res) { res.set_content("ok", "text/plain"); });
    svr.Post("/inference", [&](const httplib::Request & req, httplib::Response & res) {
        if (!req.has_file("file")) { res.status = 400; res.set_content("{\"error\":\"no file\"}", "application/json"); return; }
        const auto file = req.get_file_value("file");
        std::vector<float> pcm;
        std::vector<std::vector<float>> stereo;
        if (!read_audio_data(file.content.data(), file.content.size(), pcm, stereo, false) || pcm.empty()) {
            res.status = 400; res.set_content("{\"error\":\"could not read the audio\"}", "application/json"); return;
        }
        std::string text;
        struct parakeet_context * ctx = borrow();
        struct parakeet_full_params p = parakeet_full_default_params(PARAKEET_SAMPLING_GREEDY);
        p.n_threads = threads;
        const bool ok = parakeet_full(ctx, p, pcm.data(), (int) pcm.size()) == 0;
        if (ok) {
            const int n = parakeet_full_n_segments(ctx);
            for (int i = 0; i < n; i++) {
                const char * seg = parakeet_full_get_segment_text(ctx, i);
                if (!seg) continue;
                if (!text.empty()) text += ' ';
                text += seg;
            }
        }
        give_back(ctx);
        if (!ok) { res.status = 500; res.set_content("{\"error\":\"transcription failed\"}", "application/json"); return; }
        res.set_content("{\"text\":\"" + json_escape(text) + "\"}", "application/json");
    });
    if (!svr.listen(host.c_str(), port)) { fprintf(stderr, "could not listen on %s:%d\n", host.c_str(), port); return 1; }
    for (auto * c : all) parakeet_free(c);
    return 0;
}
