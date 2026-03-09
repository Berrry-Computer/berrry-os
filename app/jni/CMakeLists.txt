cmake_minimum_required(VERSION 3.22.1)
project(vibe C)

set(CMAKE_C_STANDARD 17)

file(GLOB VIBE_SOURCES "${CMAKE_CURRENT_SOURCE_DIR}/*.c")

# android_native_app_glue from NDK
set(ANDROID_GLUE_DIR ${ANDROID_NDK}/sources/android/native_app_glue)

add_library(vibe SHARED
    ${VIBE_SOURCES}
    ${ANDROID_GLUE_DIR}/android_native_app_glue.c
)

target_include_directories(vibe PRIVATE
    ${CMAKE_CURRENT_SOURCE_DIR}
    ${ANDROID_GLUE_DIR}
)

find_library(log-lib log)
find_library(android-lib android)
find_library(jnigraphics-lib jnigraphics)

# JSC from jsc-android npm package
if(DEFINED JSC_LIB_DIR)
    add_library(jsc SHARED IMPORTED)
    set_target_properties(jsc PROPERTIES IMPORTED_LOCATION ${JSC_LIB_DIR}/libjsc.so)
    target_include_directories(vibe PRIVATE ${JSC_INCLUDE_DIR})
    target_link_libraries(vibe ${android-lib} ${log-lib} ${jnigraphics-lib} jsc)
else()
    target_link_libraries(vibe ${android-lib} ${log-lib} ${jnigraphics-lib})
endif()
