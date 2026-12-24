#pragma once

namespace hachimic {

// Reads HACHIMIC_HOOK_PAYLOAD_B64 (or argv[1] legacy temp file path, deleting it immediately),
// performs loopback-only HMAC-SHA256 instance verification against HachiMic, submits a transient
// render, and streams 24 kHz mono PCM16 directly via StreamPlayer.
int run_hook_speak(int argc, wchar_t** argv);

}  // namespace hachimic
