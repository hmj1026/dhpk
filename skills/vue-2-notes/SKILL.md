---
name: vue-2-notes
description: 'Vue 2 (^2.5.17, Options API era) component structure and the reactivity caveats that bite when mutating reactive state. Use when writing or reviewing .vue single-file components in a Vue 2 project (resources/assets/js), or a codebase whose package.json pins vue ^2.5.x. Covers the Vue 2 reactivity caveats ($set, array index and length writes), the APIs missing from 2.5, and @vue/test-utils 1.x + vue-jest 3 testing. Not for Vue 3 or 2.7 Composition API (predates setup() / <script setup>) — load when touching components or planning a Vue 2 → 3 migration. Output: Vue 2 component guidance, migration traps, and verification gates.'
metadata:
  dhpk-name-style: portable-skill
  dhpk-capability-id: dhpk.skill.vue-2-notes
  dhpk-invocation-class: implicit-eligible
---

# Vue 2 — Options API baseline

Targets `vue ^2.5.17`. **Options API only** — the Composition API
(`setup()`, `ref`, `reactive`, `<script setup>`) does not exist here;
it arrives in 2.7 as a backport and is the default in Vue 3.

> SFCs (`.vue`) are compiled by `vue-loader` driven by Laravel Mix
> (webpack 4). Source lives under `resources/assets/js`. See the
> `laravel` family skill's `mix` selector for the build wiring.

**Lint-enforced rules** (from `plugin:vue/vue2-essential` in
`eslint-plugin-vue`): `vue/no-shared-component-data` (`data` must be a
function), `vue/no-mutating-props` (props down, events up), and
`vue/no-multiple-template-root` (single template root).

## Reactivity caveats (the classic Vue 2 traps)

Vue 2 uses `Object.defineProperty`; properties missing at creation and
certain array writes do not trigger updates.

### 1. Adding a property

```js
this.order.discount = 10; // NOT reactive
this.$set(this.order, 'discount', 10); // reactive
```

### 2. Array index assignment

```js
this.items[0] = newItem; // NOT reactive
this.$set(this.items, 0, newItem); // or: this.items.splice(0, 1, newItem)
```

### 3. Array length mutation

```js
this.items.length = 0; // NOT reactive
this.items.splice(0); // reactive
```

## What's *missing* compared to 2.7 / Vue 3

- **No Composition API** — no `setup()`, `ref`, `reactive`; use mixins or slots.
- **No `<script setup>`** — every component is an exported options object.
- **No Teleport, no Fragments** — template needs a single root element.
- **`v-model`** binds `value` + `input` only (named `v-model` is Vue 3).

Migration: 2 → 3 drops most `Vue.set` traps (Proxy reactivity), relaxes
single-root, and replaces `new Vue()` with `createApp`.

## Testing

`@vue/test-utils` **1.x** + `vue-jest` **3** compile SFCs under Jest with
`jsdom`. After `setProps` or state changes, `await wrapper.vm.$nextTick()`
before asserting on DOM or `emitted`.

## Verification

- No prop mutated in place; no index or `length` write on reactive state.
- Updates that hit reactivity caveats use `$set` or `splice`.
- `eslint-plugin-vue` with `plugin:vue/vue2-essential` reports clean.
