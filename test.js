// node test.js – prüft die Eingabe-Validierung (Schutz gegen eingeschleuste Konsolenbefehle)
const assert = require('assert');
const { buildPlan } = require('./server');

const p = buildPlan('dm', { map: 'de_mirage', time: 15, hs: true, ffa: false, bots: 2 });
assert.deepStrictEqual(p.pre.slice(-3), ['game_type 1', 'game_mode 2', 'changelevel de_mirage']);
assert.ok(p.post.includes('mp_timelimit 15') && p.post.includes('mp_damage_headshot_only 1') && p.post.includes('mp_teammates_are_enemies 0'));

assert.ok(buildPlan('aim', {}).pre.includes('host_workshop_map 3070244462'));
assert.ok(buildPlan('5v5', { knife: false }).post.includes('matchzy_knife_enabled_default false'));

assert.throws(() => buildPlan('dm', { map: 'de_dust2; rcon_password x' }));
assert.throws(() => buildPlan('dm', { time: '5; quit' }));
assert.throws(() => buildPlan('dm', { time: 999 }));
assert.throws(() => buildPlan('dm', { hs: '1; quit' }));
assert.throws(() => buildPlan('nope', {}));
console.log('alle Tests ok');
