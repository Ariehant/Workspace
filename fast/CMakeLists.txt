cmake_minimum_required(VERSION 3.25)
project(ws_fast LANGUAGES C CXX)

set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_CXX_EXTENSIONS OFF)
set(CMAKE_EXPORT_COMPILE_COMMANDS ON)
set(CMAKE_POSITION_INDEPENDENT_CODE ON)

option(WS_FAST_SANITIZE "Build with AddressSanitizer and UndefinedBehaviorSanitizer" OFF)
option(WS_FAST_FUZZ "Build the libFuzzer targets (clang only)" OFF)

# Hardening for every build (kept in step with crates/ws-fast/build.rs).
add_library(ws_fast_hardening INTERFACE)
target_compile_options(ws_fast_hardening INTERFACE
  -Wall -Wextra -Wpedantic -Wconversion -Wsign-conversion -Wshadow -Werror
  -fstack-protector-strong -fstack-clash-protection -fcf-protection
  -ftrivial-auto-var-init=zero -fno-strict-overflow -fno-delete-null-pointer-checks)
if(NOT WS_FAST_SANITIZE AND NOT CMAKE_BUILD_TYPE STREQUAL "Debug")
  # _FORTIFY_SOURCE needs optimisation, and gets in the sanitizers' way.
  target_compile_definitions(ws_fast_hardening INTERFACE _FORTIFY_SOURCE=3)
endif()
target_link_options(ws_fast_hardening INTERFACE -Wl,-z,relro,-z,now -Wl,-z,noexecstack)

if(WS_FAST_SANITIZE)
  set(sanitizers -fsanitize=address,undefined -fno-sanitize-recover=all -fno-omit-frame-pointer)
  target_compile_options(ws_fast_hardening INTERFACE ${sanitizers})
  target_link_options(ws_fast_hardening INTERFACE ${sanitizers})
endif()

add_library(ws_fast STATIC src/fastcdc.cpp)
target_include_directories(ws_fast PUBLIC include)
target_link_libraries(ws_fast PRIVATE ws_fast_hardening)

enable_testing()
add_executable(ws_fast_test tests/fastcdc_test.cpp)
target_link_libraries(ws_fast_test PRIVATE ws_fast ws_fast_hardening)
add_test(NAME fastcdc COMMAND ws_fast_test)

if(WS_FAST_FUZZ)
  add_executable(fastcdc_fuzz fuzz/fastcdc_fuzz.cpp src/fastcdc.cpp)
  target_include_directories(fastcdc_fuzz PRIVATE include)
  target_compile_options(fastcdc_fuzz PRIVATE -fsanitize=fuzzer,address,undefined -g)
  target_link_options(fastcdc_fuzz PRIVATE -fsanitize=fuzzer,address,undefined)
endif()
