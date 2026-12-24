#pragma once

namespace hachimic {

// Implements the Antigravity Stop hook directly in native C++ (zero Node / zero Python cold start).
// Always prints "{}\n" to stdout and exits 0 unless critically unrecoverable.
int run_stop_hook();

}  // namespace hachimic
