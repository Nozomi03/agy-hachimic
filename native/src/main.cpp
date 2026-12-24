#include "game_watcher.hpp"
#include "hachimic_http.hpp"
#include "stop_hook.hpp"
#include "stream_player.hpp"
#include "win_util.hpp"

#include <fcntl.h>
#include <io.h>
#include <windows.h>

#include <cstdio>
#include <string>

int wmain(int argc, wchar_t** argv) {
  // Ensure binary mode on stdin/stdout so CRLF translation never corrupts JSON-Lines or UTF-8.
  _setmode(_fileno(stdin), _O_BINARY);
  _setmode(_fileno(stdout), _O_BINARY);
  _setmode(_fileno(stderr), _O_BINARY);

  if (argc < 2) {
    std::fprintf(stderr, "Usage: hachimic-native.exe <player|game-watcher|hook-speak|stop-hook|--version>\n");
    return 2;
  }

  const std::string cmd = hachimic::wide_to_utf8(argv[1]);
  if (cmd == "--version" || cmd == "-v") {
    std::printf("hachimic-native 0.5.0\n");
    return 0;
  }
  if (cmd == "player") {
    return hachimic::run_player_daemon();
  }
  if (cmd == "game-watcher") {
    return hachimic::run_game_watcher_daemon();
  }
  if (cmd == "hook-speak") {
    return hachimic::run_hook_speak(argc, argv);
  }
  if (cmd == "stop-hook") {
    return hachimic::run_stop_hook();
  }

  std::fprintf(stderr, "Unknown subcommand: %s\n", cmd.c_str());
  return 2;
}
