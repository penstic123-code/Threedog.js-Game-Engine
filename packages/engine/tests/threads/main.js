// Threads test page: an empty headless engine as window.engine, plus the modules tests need to build their own engines (threads on vs off).
import { createEngine, world, colliders, THREE, ao } from '../../index.js';
import { characters, quests } from '@threedog/kits/rpg';
import { level } from '../../modules/level/index.js';
import { nav } from '../../modules/nav/index.js';
import { bloom, grain } from '@threedog/post-effects';
import { gfxRows } from '../../modules/settings/apply.js';
import * as coreAll from '../../index.js';   // every export, for specs that build their own engines with any module (review-guards.mjs)
import * as kitsAll from '@threedog/kits';
const all = { ...coreAll, ...kitsAll };

// mk: a throwaway headless engine on a detached canvas (specs pass createEngine so the call reads like createEngine itself)
const mk = (create, saveKey, extra = {}) => create({ canvas: document.createElement('canvas'), headless: true, urlState: false, saveKey, ui: { loading: false }, ...extra });
import { fakeCharacter } from '../contract/fakeCharacter.js';
import characterContract from '../../modules/characters/character.contract.js';
window.threedogThreads = { createEngine, world, colliders, characters, quests, level, nav, THREE, all, mk, bloom, grain, ao, gfxRows, fakeCharacter, characterContract };
const engine = window.engine = createEngine({ canvas: document.getElementById('view'), headless: true, ui: { loading: false }, urlState: false, saveKey: 'threads-test' });
engine.start();
