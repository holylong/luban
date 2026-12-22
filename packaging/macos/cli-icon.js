// Run by osascript -l JavaScript. Finder stores a file icon in its resource
// fork, which the CLI zip preserves with ditto --sequesterRsrc.
ObjC.import("AppKit");

function run(argv) {
  const icon = $.NSImage.alloc.initWithContentsOfFile(argv[0]);
  for (const file of argv.slice(1)) {
    if (!$.NSWorkspace.sharedWorkspace.setIconForFileOptions(icon, file, 0)) {
      throw new Error("Could not set CLI icon on " + file);
    }
  }
}
