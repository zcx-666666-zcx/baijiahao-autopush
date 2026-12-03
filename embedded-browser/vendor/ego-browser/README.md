# ego-browser control layer

This directory contains the TypeScript control layer from
https://github.com/citrolabs/ego-lite at commit
`56589ea8b98fd3b17a5d2316bfd8ff7b803d3293`, copied from
`package/ego-browser/src`. Test files, fixtures, build scripts, and generated
artifacts are excluded. The source is distributed under the MIT license in
`LICENSE`, copyright 2026 CitroLabs.

The upstream repository contains the Node/CDP control layer, not the
proprietary ego-lite browser application or its native `ego` bindings. This
product must provide its own compatible browser host and native bindings.
The upstream package declares Node.js >= 22 and `acorn` as a runtime dependency.
