// Plays a recorded activity back on a map, and films it. Each picture of a
// film is drawn, waited for until every tile it needs is there, and only then
// encoded, so the film is smooth however slow the phone.
//
// What to show is all decided by the app, picture by picture, and comes as a
// script (`replay_script.dart`): this page works nothing out for itself. The
// app's end is `ReplayView.kt`, which serves the page and offers it `Phone`:
// `say(json)` to tell the app something, and `begin`, `sample` and `end` to
// write the film.

import { Map as LandMap } from './maplibre-gl.mjs';

const element = (id) => document.getElementById(id);
const say = (kind, more = {}) => Phone.say(JSON.stringify({ kind, ...more }));
const describe = (error) => String((error && error.message) || error);

window.addEventListener('error', (e) => say('problem', { text: e.message }));
window.addEventListener('unhandledrejection', (e) =>
  say('problem', { text: describe(e.reason) }));

let map;
let script;

/** Tiles that could not be fetched since a film began. */
let missing = 0;

/** Set while playing: when, by the page's clock, and from which picture. */
let playing;

/** The picture showing. */
let shown = 0;

/** Counts what has been opened, so that what is still opening can tell it
 * has been overtaken. */
let openings = 0;

/** Fits the picture, which has the film's own size, into the space there is. */
function fit() {
  if (!script) return;
  const scale = Math.min(innerWidth / script.across, innerHeight / script.down);
  const left = (innerWidth - script.across * scale) / 2;
  const top = (innerHeight - script.down * scale) / 2;
  element('stage').style.transform = `translate(${left}px, ${top}px) scale(${scale})`;
}
window.addEventListener('resize', fit);

const mix = (a, b, share) => a + (b - a) * share;

/** The place at picture `at`, which may be between two. */
function between(list, at) {
  const low = Math.max(0, Math.min(list.length - 1, Math.floor(at)));
  const high = Math.min(list.length - 1, low + 1);
  return list[low].map((v, i) => mix(v, list[high][i], at - low));
}

function mapStyle() {
  const { style, photos, hilly, colours, pieces } = script;
  const made = photos
    ? {
        version: 8,
        sources: { photos: { type: 'raster', url: photos, tileSize: 512 } },
        layers: [{ id: 'photos', type: 'raster', source: 'photos' }],
      }
    : structuredClone(style);
  if (hilly) {
    const land = {
      type: 'raster-dem',
      tiles: ['https://tiles.mapterhorn.com/{z}/{x}/{y}.webp'],
      encoding: 'terrarium',
      tileSize: 512,
      maxzoom: 12,
    };
    made.sources.land = land;
    made.terrain = { source: 'land', exaggeration: 1 };
    made.sky = {
      'sky-color': colours.sky,
      'horizon-color': colours.horizon,
      'fog-color': colours.horizon,
      'fog-ground-blend': 0.6,
      'horizon-fog-blend': 0.6,
      'sky-horizon-blend': 0.8,
      'atmosphere-blend': 0,
    };
    if (!photos) {
      // A source of its own, as MapLibre asks: shading is drawn from tiles of
      // another size than the ground's shape is.
      made.sources.shade = land;
      made.layers.splice(made.layers.findIndex((each) => each.id === 'water'), 0, {
        id: 'hills',
        type: 'hillshade',
        source: 'shade',
        paint: {
          'hillshade-exaggeration': 0.8,
          'hillshade-shadow-color': colours.shadow,
          'hillshade-highlight-color': colours.highlight,
          'hillshade-accent-color': colours.shadow,
        },
      });
      const names = made.layers.findIndex((each) => each.type === 'symbol');
      made.layers.splice(names < 0 ? made.layers.length : names, 0, {
        id: 'buildings',
        type: 'fill-extrusion',
        source: 'map',
        'source-layer': 'building',
        minzoom: 14,
        paint: {
          'fill-extrusion-color': colours.building,
          'fill-extrusion-height': ['coalesce', ['get', 'render_height'], 4],
          'fill-extrusion-base': ['coalesce', ['get', 'render_min_height'], 0],
          // The track shows through the ones it goes behind.
          'fill-extrusion-opacity': 0.45,
        },
      });
    }
  }
  const line = (id, data, colour, width, opacity) => {
    made.sources[id] = { type: 'geojson', data };
    // Before the buildings: drawn after them, it would be cut off by each
    // one it goes behind.
    const over = made.layers.findIndex((each) => each.id === 'buildings');
    made.layers.splice(over < 0 ? made.layers.length : over, 0, {
      id,
      type: 'line',
      source: id,
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: { 'line-color': colour, 'line-width': width, 'line-opacity': opacity },
    });
  };
  line('ahead', drawing(pieces), colours.ahead, 4, 0.55);
  line('casing', drawing([]), colours.casing, 9, 1);
  line('behind', drawing([]), ['get', 'colour'], 6, 1);
  return made;
}

/** Pieces of the route as the map takes them. */
function drawing(pieces) {
  return {
    type: 'FeatureCollection',
    features: pieces.map(({ band, line }) => ({
      type: 'Feature',
      properties: { colour: script.colours.paces[band] },
      geometry: { type: 'LineString', coordinates: line.map(([lon, lat]) => [lon, lat]) },
    })),
  };
}

/** The pieces done by `metres`, the last cut off there, at `spot`. */
function done(metres, spot) {
  const pieces = [];
  for (const piece of script.pieces) {
    if (piece.line[0][2] >= metres) break;
    const line = piece.line.filter((point) => point[2] < metres);
    if (line.length < piece.line.length) line.push(spot);
    pieces.push({ band: piece.band, line });
  }
  return pieces;
}

function cameraAt(at) {
  const [lon, lat, height, pitch, turn] = between(script.views, at);
  // MapLibre's camera stands one and a half pictures' height from what it
  // looks at, so how much ground that is decides the zoom.
  const pixel = script.away / (1.5 * script.down);
  const world = 40075016.686 * Math.cos((lat * Math.PI) / 180);
  return {
    center: [lon, lat],
    elevation: height,
    zoom: Math.log2(world / (512 * pixel)),
    pitch,
    bearing: turn,
  };
}

/** Makes the map ready for `made`, the app's script, in place of any before. */
async function open(made) {
  const turn = ++openings;
  pause();
  map?.remove();
  map = undefined;
  const density = Math.min(made.width, made.height) / 400;
  script = { ...made, density, across: made.width / density, down: made.height / density };
  shown = 0;
  element('stage').style.width = `${script.across}px`;
  element('stage').style.height = `${script.down}px`;
  element('over').width = made.width;
  element('over').height = made.height;
  element('logo').hidden = !made.logo;
  if (made.logo) element('logo').src = made.logo;
  fit();
  map = new LandMap({
    container: 'land',
    style: mapStyle(),
    interactive: false,
    attributionControl: false,
    pixelRatio: density,
    maxCanvasSize: [made.width, made.height],
    fadeDuration: 0,
    maxPitch: 75,
    // The app has worked out how high the camera stands from the land itself.
    // Left to the map it would jump as each closer look at the ground arrives.
    centerClampedToGround: false,
    ...cameraAt(0),
  });
  map.on('error', (e) => {
    const status = e.error?.status;
    // The survey has nothing out to sea, and says so.
    if (status === 404) return;
    missing++;
    say('tile', { status: status ?? null });
  });
  const loaded = new Promise((resolve) => map.once('load', resolve));
  await Promise.all([
    loaded,
    document.fonts.load('400 10px Geist'),
    document.fonts.load('600 10px Geist'),
  ]);
  if (turn !== openings) return;
  look(0);
  await settled();
  if (turn !== openings) return;
  present();
  say('ready');
}

/** Turns the map to picture `at`. */
function look(at) {
  shown = at;
  const [lon, lat, metres] = between(script.spots, at);
  const data = drawing(done(metres, [lon, lat]));
  map.getSource('behind').setData(data);
  map.getSource('casing').setData(data);
  map.jumpTo(cameraAt(at));
}

/** Once everything the map needs is there and drawn, or 15 seconds. */
function settled() {
  return new Promise((resolve) => {
    let late;
    const wait = () => {
      late = setTimeout(() => {
        // Out of sight nothing is drawn, so nothing is late either.
        if (document.hidden) return wait();
        missing++;
        resolve();
      }, 15000);
    };
    wait();
    map.once('idle', () => {
      clearTimeout(late);
      resolve();
    });
    map.triggerRepaint();
  });
}

/** Puts the panel over the map on screen. */
function present() {
  const brush = element('over').getContext('2d');
  brush.clearRect(0, 0, script.width, script.height);
  panel(brush);
}

/** The runner, the figures, the shape of the land and the credits. */
function panel(brush) {
  const { density, across, down, colours, labels, profile } = script;
  const [lon, lat, metres] = between(script.spots, shown);
  const picture = Math.min(script.spots.length - 1, Math.round(shown));
  const reading = script.readings[
    Math.min(script.readings.length - 1, Math.floor(picture / script.held))];
  const edge = 20;
  brush.save();
  brush.scale(density, density);
  brush.textBaseline = 'alphabetic';

  const spot = map.project([lon, lat]);
  brush.beginPath();
  brush.arc(spot.x, spot.y, 8, 0, 2 * Math.PI);
  brush.fillStyle = colours.accent;
  brush.fill();
  brush.lineWidth = 3;
  brush.strokeStyle = colours.text;
  brush.stroke();

  // The map fades out behind the words, at the top and at the bottom.
  const fade = (from, to) => {
    const shade = brush.createLinearGradient(0, from, 0, to);
    shade.addColorStop(0, `${colours.scrim}e6`);
    shade.addColorStop(0.6, `${colours.scrim}99`);
    shade.addColorStop(1, `${colours.scrim}00`);
    brush.fillStyle = shade;
    brush.fillRect(0, Math.min(from, to), across, Math.abs(to - from));
  };
  fade(0, 168);
  fade(down, down - (profile.length ? 136 : 60));

  const write = (text, x, y, size, weight, colour) => {
    brush.font = `${weight} ${size}px Geist`;
    brush.fillStyle = colour;
    brush.fillText(text, x, y);
    return x + brush.measureText(text).width;
  };
  const figure = ([value, unit], x, y, size, small) => {
    const end = write(value, x, y, size, 600, colours.text);
    return unit ? write(unit, end + small * 0.35, y, small, 400, colours.quiet) : end;
  };
  figure([script.distances[picture], labels.distanceUnit], edge, 66, 48, 18);
  const columns = [
    [labels.pace, [reading.pace, labels.paceUnit]],
    [labels.time, [script.times[picture]]],
    ...(reading.heart ? [[labels.heart, [reading.heart, labels.heartUnit]]] : []),
  ];
  columns.forEach(([label, value], i) => {
    const x = edge + i * 120;
    write(label, x, 94, 11, 400, colours.quiet);
    figure(value, x, 117, 21, 12);
  });

  if (profile.length) {
    const top = down - 92;
    const foot = down - 36;
    const lowest = Math.min(...profile);
    // Flat ground stays flat: less than 20 metres of it is not a hill.
    const range = Math.max(20, Math.max(...profile) - lowest);
    const wide = across - 2 * edge;
    const x = (i) => edge + (wide * i) / (profile.length - 1);
    const y = (height) => foot - ((height - lowest) / range) * (foot - top - 14);
    const share = (metres - script.from) / (script.to - script.from);
    const reached = share * (profile.length - 1);
    const shape = (upTo, colour) => {
      brush.beginPath();
      brush.moveTo(edge, foot);
      for (let i = 0; i <= Math.floor(upTo); i++) brush.lineTo(x(i), y(profile[i]));
      const [height] = between(profile.map((each) => [each]), upTo);
      brush.lineTo(x(upTo), y(height));
      brush.lineTo(x(upTo), foot);
      brush.closePath();
      brush.fillStyle = colour;
      brush.fill();
      return height;
    };
    shape(profile.length - 1, `${colours.text}40`);
    const height = shape(reached, colours.accent);
    brush.beginPath();
    brush.arc(x(reached), y(height), 4, 0, 2 * Math.PI);
    brush.fillStyle = colours.text;
    brush.fill();
    const end = write(labels.height, edge, top - 6, 11, 400, colours.quiet);
    figure([reading.height, labels.heightUnit], end + 8, top - 6, 15, 11);
  }
  write(script.credits, edge, down - 14, 9, 400, colours.text);
  brush.restore();
}

function step(now) {
  if (!playing) return;
  playing.since ??= now;
  const last = script.spots.length - 1;
  const at = playing.from + ((now - playing.since) / 1000) * script.rate;
  look(Math.min(last, at));
  map.redraw();
  present();
  if (at >= last) {
    playing = undefined;
    say('ended');
    return;
  }
  if (now - (playing.told ?? 0) > 200) {
    playing.told = now;
    say('at', { share: shown / last });
  }
  requestAnimationFrame(step);
}

/** Plays on from where it is, or from the start when it is at the end. */
function play() {
  if (playing || !map) return;
  playing = { from: shown >= script.spots.length - 1 ? 0 : shown };
  requestAnimationFrame(step);
}

function pause() {
  playing = undefined;
}

/** Shows `share` of the way through. */
function seek(share) {
  if (!map) return;
  look(share * (script.spots.length - 1));
  map.redraw();
  present();
  if (playing) playing = { from: shown };
}

/** Bytes as text, which is all that crosses to the app. */
function packed(bytes) {
  let text = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    text += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  }
  return btoa(text);
}

/** Whether this web view can make the film. */
async function canEncode(settings) {
  if (typeof VideoEncoder === 'undefined') return false;
  try {
    return (await VideoEncoder.isConfigSupported(settings)).supported === true;
  } catch {
    return false;
  }
}

/** Films every picture of the script, and says how it is going. */
async function film() {
  pause();
  const { width, height, rate, bits } = script;
  const settings = {
    codec: 'avc1.640028',
    width,
    height,
    bitrate: bits,
    framerate: rate,
    avc: { format: 'annexb' },
  };
  if (!(await canEncode(settings))) {
    say('failed', { why: 'cannot' });
    return;
  }
  const turn = openings;
  let failure;
  const check = (answer) => {
    if (answer) failure ??= { why: 'phone', text: answer };
  };
  const canvas = new OffscreenCanvas(width, height);
  const brush = canvas.getContext('2d', { alpha: false });
  const encoder = new VideoEncoder({
    output: (chunk) => {
      const bytes = new Uint8Array(chunk.byteLength);
      chunk.copyTo(bytes);
      if (!failure) check(Phone.sample(packed(bytes), chunk.timestamp, chunk.type === 'key'));
    },
    error: (e) => (failure ??= { why: 'phone', text: describe(e) }),
  });
  encoder.configure(settings);
  check(Phone.begin(width, height, rate, bits));
  const pictures = script.spots.length;
  missing = 0;
  for (let i = 0; i < pictures && !failure; i++) {
    look(i);
    await settled();
    if (turn !== openings) failure = { why: 'stopped' };
    else if (missing) failure = { why: 'map' };
    if (failure) break;
    map.redraw();
    brush.drawImage(map.getCanvas(), 0, 0, width, height);
    panel(brush);
    present();
    const frame = new VideoFrame(canvas, {
      timestamp: Math.round((i * 1e6) / rate),
      duration: Math.round(1e6 / rate),
    });
    encoder.encode(frame, { keyFrame: i % (rate * 2) === 0 });
    frame.close();
    while (encoder.encodeQueueSize > 3 && !failure) {
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    if (i % 5 === 0) say('filming', { share: i / pictures });
  }
  if (!failure) await encoder.flush();
  if (encoder.state !== 'closed') encoder.close();
  check(Phone.end(Boolean(failure)));
  if (failure) say('failed', failure);
  else say('filmed');
}

/** What the app asks of the page; what goes wrong is told, never thrown. */
window.replay = {
  open: (made) => open(made).catch((e) => say('problem', { text: describe(e) })),
  play,
  pause,
  seek,
  /** Stops a film being made. */
  stop: () => {
    openings++;
  },
  film: () =>
    film().catch((e) => {
      Phone.end(true);
      say('failed', { why: 'phone', text: describe(e) });
    }),
};
say('loaded');
