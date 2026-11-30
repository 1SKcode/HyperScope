<div align="center">

# HyperScope

WebGL2 treemap viewer for large codebases. Renders the file tree on the GPU and streams syntax-highlighted source code as you zoom in.

![WebGL2](https://img.shields.io/badge/WebGL2-Instanced-38bdf8?style=flat-square&labelColor=0f172a)
![Zero Dependencies](https://img.shields.io/badge/Dependencies-Zero-34d399?style=flat-square&labelColor=0f172a)
![Node.js](https://img.shields.io/badge/Node.js-18%2B-a78bfa?style=flat-square&labelColor=0f172a)

<br />

<img src="docs/assets/hero.png" alt="HyperScope overview of V8" width="100%" />

</div>

<table>
  <tr>
    <td width="50%">
      <img src="docs/assets/mid-zoom.png" alt="Mid-zoom code minimaps" width="100%" />
      <p align="center"><sub>Mid-zoom: multi-column code minimaps</sub></p>
    </td>
    <td width="50%">
      <img src="docs/assets/code-zoom.png" alt="Zoomed-in source code with Inspector" width="100%" />
      <p align="center"><sub>Close-up: live source code &amp; Inspector</sub></p>
    </td>
  </tr>
</table>

<div align="center">
  <img src="docs/assets/search.png" alt="Search highlighting across the treemap" width="84%" />
  <p><sub>Path search with live treemap highlighting</sub></p>
</div>

## Usage

```bash
git clone https://github.com/1SKcode/HyperScope.git
cd HyperScope
node server.js /path/to/repo
```

Open `http://127.0.0.1:3456`. More folders can be added from the UI (`Index Folder`) or with `node indexer.js /path/to/repo --name myrepo`.

Windows scripts: `.\start.ps1` launches the server and opens the browser; `.\download-chromium.ps1` clones and indexes Chromium.

## Controls

| Input | Action |
| :--- | :--- |
| `Wheel` | Zoom at cursor |
| `Drag` | Pan |
| `Click` | Inspect file or directory |
| `Double click` | Fly to block |
| `R` / `Home` | Reset camera |
| `/` / `Ctrl+F` | Focus search |

## Tests

```bash
npm test
```
