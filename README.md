# vvideojs

A web-based player for adaptive streaming and visualization of a single dynamic point cloud sequence.

**[Live Demo](https://quangnguyenlong.github.io/vvideojs/)**

## Features

- MPEG-DASH-based point cloud streaming.
- Rate-based representation adaptation using effective bandwidth estimation.
- Octree-based point cloud decoding using [filrg-pcc](https://github.com/filrg/pcc), compiled to WebAssembly.
- Asynchronous segment decoding through Web Workers.
- Buffered frame playback and interactive 3D navigation using WebGL.


