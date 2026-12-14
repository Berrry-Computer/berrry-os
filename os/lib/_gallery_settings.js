var modes = [
  { id: 'bayer', label: 'Bayer' },
  { id: 'atkinson', label: 'Atkinson' },
  { id: 'none', label: 'Off' },
  { id: 'contrast', label: 'Color contrast' },
  { id: 'edges', label: 'Color edges' },
  { id: 'hatch', label: 'Hue hatch' },
  { id: 'hatch-atkinson', label: 'Atkinson hatch' },
  { id: 'hatch-floyd', label: 'Floyd hatch' },
  { id: 'hatch-bold', label: 'Bold hatch' },
  { id: 'red', label: 'Red filter' },
  { id: 'green', label: 'Green filter' },
  { id: 'blue', label: 'Blue filter' }
];

var grayLevels = [4, 8, 16];

function read(env) {
  var settings = readSharedSettings(env);
  var mode = modes.find(function(item) { return item.id === settings.galleryDither; });
  return {
    mode: mode || modes.find(function(item) { return item.id === 'hatch'; }),
    levels: grayLevels.indexOf(settings.galleryGrayLevels) >= 0 ? settings.galleryGrayLevels : 8
  };
}

function select(env, hit) {
  var mode = modes.find(function(item) { return hit === 'dither:' + item.id; });
  var levels = grayLevels.find(function(count) { return hit === 'dither:levels:' + count; });
  if (!mode && !levels) return null;
  var settings = readSharedSettings(env);
  if (mode) settings.galleryDither = mode.id;
  else if (settings.galleryDither === 'hatch-floyd') settings.galleryGrayLevels = levels;
  else return null;
  return writeSharedSettings(env, settings);
}

module.exports = { modes: modes, grayLevels: grayLevels, read: read, select: select };
