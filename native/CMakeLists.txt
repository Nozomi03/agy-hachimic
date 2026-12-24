cmake_minimum_required(VERSION 3.20)
project(hachimic-native VERSION 0.5.0 LANGUAGES CXX)

set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_CXX_EXTENSIONS OFF)

# Static CRT (/MT) so the binary ships with zero external MSVC redistributable DLLs.
if(MSVC)
  set(CMAKE_MSVC_RUNTIME_LIBRARY "MultiThreaded$<$<CONFIG:Debug>:Debug>")
endif()

add_executable(hachimic-native
  src/main.cpp
  src/win_util.cpp
  src/stream_player.cpp
  src/game_watcher.cpp
  src/hachimic_http.cpp
  src/stop_hook.cpp
  src/version.rc
)

target_include_directories(hachimic-native PRIVATE
  ${CMAKE_CURRENT_SOURCE_DIR}/src
  ${CMAKE_CURRENT_SOURCE_DIR}/third_party
)

target_compile_definitions(hachimic-native PRIVATE
  UNICODE
  _UNICODE
  WIN32_LEAN_AND_MEAN
  NOMINMAX
  _CRT_SECURE_NO_WARNINGS
)

if(MSVC)
  target_compile_options(hachimic-native PRIVATE
    /utf-8
    /W4
    /permissive-
    /guard:cf
    /sdl
  )
  target_link_options(hachimic-native PRIVATE
    /GUARD:CF
    /DYNAMICBASE
    /NXCOMPAT
    /HIGHENTROPYVA
    /SUBSYSTEM:CONSOLE
  )
endif()

target_link_libraries(hachimic-native PRIVATE
  winmm
  ws2_32
  bcrypt
  shell32
  advapi32
  user32
)

install(TARGETS hachimic-native RUNTIME DESTINATION bin)
