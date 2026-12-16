#!/bin/bash
# Builds parakeet-server against the whisper.cpp checkout in ~/whisper.cpp (its CMake build must exist:
# cmake -B build && cmake --build build -j). Output: ~/whisper.cpp/build/bin/parakeet-server.
set -euo pipefail
W="${WHISPER_CPP:-$HOME/whisper.cpp}"
HERE="$(cd "$(dirname "$0")" && pwd)"
g++ -O2 -std=c++17 -pthread \
    -I "$W/include" -I "$W/ggml/include" -I "$W/examples" -I "$W/examples/server" \
    "$HERE/parakeet-server.cpp" "$W/build/examples/libcommon.a" \
    -L "$W/build/bin" -lparakeet -lwhisper -lggml -lggml-base -lggml-cpu \
    -Wl,-rpath,"$W/build/bin" \
    -o "$W/build/bin/parakeet-server"
echo "built $W/build/bin/parakeet-server"
