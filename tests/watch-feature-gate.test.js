import test from "node:test";
import assert from "node:assert/strict";
import { featureForCommand, FEATURE_SPECS } from "../core/feature-config-spec.js";

// /watch and /movie are one command (commands/media/watch.js reuses movie.js), and one page switches it: Cinema. The command reads
// that page's table itself, so the general gate leaves both names alone.
test("/watch and /movie have one switch, the Cinema page's", () => {
    assert.equal(featureForCommand("movie"), null);
    assert.equal(featureForCommand("watch"), null);
    assert.equal(FEATURE_SPECS.jellyfin, undefined, "no second page");
    assert.deepEqual(FEATURE_SPECS.cinema.commands, ["/watch"]);
    assert.deepEqual(FEATURE_SPECS.cinema.fields.map((f) => f.key), ["enabled", "host_role_id", "control_role_id", "default_vc_id", "jellyfin_library_id"]);
});
