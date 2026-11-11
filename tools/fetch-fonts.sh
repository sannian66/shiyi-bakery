#!/bin/sh
# 下载手写字体原文件（SIL OFL 1.1），用于 build-assets.mjs 生成子集
cd "$(dirname "$0")/fonts-src" && curl -L -o LongCang-Regular.ttf https://github.com/google/fonts/raw/main/ofl/longcang/LongCang-Regular.ttf
