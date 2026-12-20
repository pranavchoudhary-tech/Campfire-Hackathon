// Tests for Shadow Descent's collision code and game loop.
// Run from the repo folder with:  node --test
//
// The game is a single HTML file, so these tests load its <script> into a
// Node VM with a stand-in canvas and window, and drive the real game code.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const html = fs.readFileSync(path.join(__dirname, '..', 'ShadowDescent.html'), 'utf8');
const source = html.match(/<script>([\s\S]*)<\/script>/)[1];

// Stand-in for the canvas 2D context: any property or call gives back the
// stand-in again, and it reads as 0 in arithmetic.
const stub = new Proxy(function () {}, {
  get: (_, key) => (key === Symbol.toPrimitive ? () => 0 : stub),
  set: () => true,
  apply: () => stub,
});

function loadGame() {
  const listeners = {};
  const canvas = { style: {}, getContext: () => stub };
  const page = {
    document: { getElementById: () => canvas },
    window: {
      innerWidth: 1280, innerHeight: 760,
      addEventListener: (type, fn) => { listeners[type] = fn; },
    },
    location: { reload() { page.reloaded = true; } },
    requestAnimationFrame: () => 0,   // the tests call loop() themselves
    setTimeout: () => 0,
  };
  vm.createContext(page);
  vm.runInContext(source, page);
  // Top-level let/const are not properties of the context object, so a
  // second script in the same context hands them over.
  const game = vm.runInContext(`({
    P, K, JP, overlap, resolveX, resolveY, update, loop, buildLevel1,
    get platforms() { return platforms; }, set platforms(v) { platforms = v; },
    get enemies() { return enemies; },
    get frame() { return frame; },
    set state(v) { gameState = v; },
  })`, page);
  return { game, page, listeners };
}

// Level 1 without enemies, the player placed at (x, y) and given one step to
// settle. `platforms` swaps in a test layout.
function level1(x, y = 370, platforms) {
  const { game } = loadGame();
  game.buildLevel1();
  if (platforms) game.platforms = platforms;
  game.state = 'playing';
  game.enemies.length = 0;
  game.P.x = x;
  game.P.y = y;
  game.update();
  return game;
}

const run = (game, steps) => { for (let i = 0; i < steps; i++) game.update(); };
const FLAT = [{ x: -100, y: 420, w: 6000, h: 30 }];

// A box the size of the player.
const body = (x, y, vx, vy) => ({ x, y, w: 26, h: 50, vx, vy, onGround: false, onWall: 0, slideH: false });

// ── resolveX / resolveY ─────────────────────────────────────

test('resolveY lands on two overlapping floors instead of pushing through them', () => {
  const { game } = loadGame();
  // The two floors of the first slide zone
  game.platforms = [{ x: 1080, y: 420, w: 190, h: 30 }, { x: 1050, y: 420, w: 250, h: 30 }];
  for (const [y, vy] of [[370, 0.52], [360, 16]]) {   // one gravity step, full-speed fall
    const e = body(1100, y, 0, vy);
    game.resolveY(e, vy);
    assert.deepEqual([e.y, e.vy, e.onGround], [370, 0, true], `falling at ${vy}`);
  }
});

test('resolveY stops a jump at the underside of a ceiling', () => {
  const { game } = loadGame();
  game.platforms = [{ x: 1010, y: 325, w: 270, h: 14 }, { x: 1050, y: 420, w: 250, h: 30 }];
  const e = body(1100, 345, 0, -13);
  game.resolveY(e, -13);
  assert.deepEqual([e.y, e.vy, e.onGround], [339, 0, false]);
});

test('resolveX stops at the first of two overlapping walls', () => {
  const { game } = loadGame();
  game.platforms = [{ x: 100, y: 0, w: 18, h: 400 }, { x: 105, y: 0, w: 30, h: 400 }];
  const right = body(72, 300, 9, 0);
  game.resolveX(right, 9);
  assert.deepEqual([right.x, right.vx, right.onWall], [74, 0, 1]);
  const left = body(140, 300, -9, 0);
  game.resolveX(left, -9);
  assert.deepEqual([left.x, left.vx, left.onWall], [135, 0, -1]);
});

// ── Level 1 ─────────────────────────────────────────────────

test('standing on either slide zone floor keeps the player in place', () => {
  for (const x of [1100, 2700]) {
    const game = level1(x);
    run(game, 300);   // 5 seconds
    assert.deepEqual([game.P.x, game.P.y, game.P.lives], [x, 370, 3], `slide zone at x=${x}`);
  }
});

test('running across either slide zone floor stays on top of it', () => {
  for (const x of [1060, 2660]) {
    const game = level1(x);
    game.K.ArrowRight = true;
    for (let i = 0; i < 40; i++) {
      const before = game.P.x;
      game.update();
      assert.deepEqual([game.P.x - before, game.P.y], [5.5, 370], `step ${i} from x=${x}`);
    }
  }
});

test('onGround stays true on every frame while standing still', () => {
  const game = level1(1400);
  for (let i = 0; i < 60; i++) {
    game.update();
    assert.equal(game.P.onGround, true, `frame ${i}`);
  }
});

test('the slide starts on whichever frame the key is pressed', () => {
  for (let wait = 1; wait <= 4; wait++) {
    const game = level1(100, 370, FLAT);
    game.K.ArrowRight = true;
    run(game, wait);
    game.K.ArrowDown = game.JP.ArrowDown = true;
    game.update();
    assert.equal(game.P.slideH, true, `pressed after running ${wait} frames`);
  }
});

test('level 1 enemies start on top of a platform and none fall out of the level', () => {
  const { game } = loadGame();
  game.buildLevel1();
  game.state = 'playing';
  for (const e of game.enemies) {
    const inside = game.platforms.some(p => game.overlap(e, p));
    const onTop = game.platforms.some(p => e.y + e.h === p.y && e.x < p.x + p.w && e.x + e.w > p.x);
    assert.ok(!inside && onTop, `enemy at (${e.x}, ${e.y})`);
  }
  run(game, 180);   // 3 seconds, the player still at the start
  assert.equal(game.enemies.length, 8);
});

test('holding into a wall keeps wallsliding and wall-jumps away', () => {
  const walls = [
    { x: 0, y: 0, w: 18, h: 450 },
    { x: 782, y: 0, w: 18, h: 450 },
    { x: 0, y: 420, w: 800, h: 30 },
  ];
  for (const [startX, key, wallDir] of [[750, 'ArrowRight', 1], [24, 'ArrowLeft', -1]]) {
    const game = level1(startX, 150, walls);
    game.K[key] = true;
    run(game, 10);
    assert.equal(game.P.state, 'wallslide');
    assert.equal(game.P.onWall, wallDir);
    assert.equal(game.P.facing, -wallDir);
    assert.ok(game.P.vy <= 1.8 + 0.52 + 1e-9, `wallslide vy=${game.P.vy}`);
    game.JP.Space = true;
    game.update();
    assert.equal(game.P.facing, -wallDir);
    assert.equal(game.P.vx, -wallDir * 9);
    assert.equal(game.P.state, 'jump');
  }
});

test('walking left from the start of level 1 stops at the edge of the screen', () => {
  const game = level1(80);
  game.K.ArrowLeft = true;
  run(game, 300);
  assert.deepEqual([game.P.x, game.P.y, game.P.lives], [0, 370, 3]);
});

test('standing up under a low platform does not throw the player sideways', () => {
  // On the safety net under the platform at x=3100, y=390: standing up after
  // sliding there leaves the top of the body inside that platform.
  const game = level1(3120, 398);
  run(game, 30);
  assert.deepEqual([game.P.x, game.P.y, game.P.lives], [3120, 398, 3]);
});

test('respawning inside a floor costs no second life', () => {
  // Standing on the safety net in the gap after x=450; the respawn point,
  // 60px back, is inside the floor that ends there.
  const game = level1(470, 398);
  game.P.hp = 0;
  run(game, 300);
  assert.equal(game.P.lives, 2);
  assert.equal(game.P.onGround, true);
});

// ── Game loop and page ──────────────────────────────────────

test('the game runs at the same speed at 30, 60, 120 and 144 Hz', () => {
  const distance = (hz) => {
    const game = level1(100, 370, FLAT);
    game.K.ArrowRight = true;
    for (let t = 0; t < 1000; t += 1000 / hz) game.loop(t);   // one second of frames
    return game.P.x - 100;
  };
  const d60 = distance(60);
  assert.ok(Math.abs(d60 - 60 * 5.5) <= 5.5, `60 Hz covered ${d60}px`);
  for (const hz of [30, 120, 144]) {
    const d = distance(hz);
    assert.ok(Math.abs(d - d60) <= 5.5, `${hz} Hz covered ${d}px, 60 Hz covered ${d60}px`);
  }
});

test('resizing the window does not reload the page', () => {
  // The canvas is scaled by CSS, which a Node test can't run; this guards
  // against a resize handler that reloads the page coming back.
  const { game, page, listeners } = loadGame();
  game.buildLevel1();
  listeners.resize?.();
  assert.equal(page.reloaded, undefined);
});
