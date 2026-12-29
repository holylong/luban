// Run with Electron after editing the SVGs. Package builds use the checked-in
// PNGs and ICOs, so even the CLI-only build works without downloading Electron.
const { app, BrowserWindow, nativeImage } = require("electron");
const { readFileSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");

const asset = name => join(__dirname, "..", "assets", name);

function windowsIcon(image) {
  // Match luban.ico's 32-bit PNG frames. ICO stores width/height 256 as 0.
  const sizes = [16, 24, 32, 48, 64, 128, 256];
  const header = Buffer.alloc(6 + 16 * sizes.length);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(sizes.length, 4);
  let offset = header.length;
  const frames = sizes.map((size, index) => {
    const frame = image.resize({ width: size, height: size, quality: "best" }).toPNG();
    const entry = 6 + index * 16;
    header[entry] = header[entry + 1] = size % 256;
    header.writeUInt16LE(1, entry + 4);
    header.writeUInt16LE(32, entry + 6);
    header.writeUInt32LE(frame.length, entry + 8);
    header.writeUInt32LE(offset, entry + 12);
    offset += frame.length;
    return frame;
  });
  return Buffer.concat([header, ...frames]);
}

async function render(svg) {
  const window = new BrowserWindow({ show: false });
  try {
    await window.loadURL("about:blank");
    const url = "data:image/svg+xml;base64," + readFileSync(svg).toString("base64");
    const png = await window.webContents.executeJavaScript(`(async () => {
      const image = new Image();
      image.src = ${JSON.stringify(url)};
      await image.decode();
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = 1024;
      canvas.getContext("2d").drawImage(image, 0, 0);
      return canvas.toDataURL();
    })()`);
    return nativeImage.createFromDataURL(png);
  } finally {
    window.destroy();
  }
}

app.disableHardwareAcceleration();
app.on("window-all-closed", () => {});
app.whenReady().then(async () => {
  for (const kind of ["cli", "desktop-dsh", "creator", "soul"]) {
    const png = asset(`${kind}-app-1024.png`);
    const image = kind === "creator" ? nativeImage.createFromPath(png) : await render(asset(`${kind}-app.svg`));
    if (image.isEmpty()) throw new Error(`Missing artwork for ${kind}`);
    if (kind !== "creator") writeFileSync(png, image.toPNG());
    // Windows icons use the whole square. The other platforms use the inset artwork.
    const tile = image.crop({ x: 100, y: 100, width: 824, height: 824 });
    writeFileSync(asset(`${kind}.ico`), windowsIcon(tile));
    if (kind === "soul") {
      for (const size of [18, 36]) {
        writeFileSync(asset(size === 18 ? "soul-tray.png" : "soul-tray@2x.png"), tile.resize({ width: size }).toPNG());
      }
    }
  }
  app.quit();
}).catch(error => { console.error(error); app.exit(1); });
