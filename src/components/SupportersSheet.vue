<script setup lang="ts">
import { onBeforeUnmount, onMounted } from 'vue'
import { t } from '../i18n'
import { icon } from '../icons'
import { SUPPORTERS, openSupport, showSupport } from '../supporters'

const emit = defineEmits<{ close: [] }>()

function onKey(e: KeyboardEvent) {
  if (e.key === 'Escape') emit('close')
}
onMounted(() => window.addEventListener('keydown', onKey))
onBeforeUnmount(() => window.removeEventListener('keydown', onKey))
</script>

<template>
  <div class="overlay" @click.self="emit('close')">
    <div class="panel" role="dialog" :aria-label="t('supportersTitle')">
      <header>
        <h2>{{ t('supportersTitle') }}</h2>
        <button class="x" :aria-label="t('kbClose')" @click="emit('close')"><img class="xi" :src="icon('ui-close')" alt="" /></button>
      </header>
      <ul v-if="SUPPORTERS.length" class="names">
        <li v-for="(name, i) in SUPPORTERS" :key="i">{{ name }}</li>
      </ul>
      <p v-else class="empty">{{ t('supportersEmpty') }}</p>
      <template v-if="showSupport">
        <p class="hint">{{ t('supportersHint') }}</p>
        <button class="go" @click="openSupport">♥ {{ t('supportButton') }}</button>
      </template>
    </div>
  </div>
</template>

<style scoped>
.overlay {
  position: fixed;
  inset: 0;
  z-index: 20;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 16px;
  background: rgba(5, 10, 8, 0.6);
  backdrop-filter: blur(3px);
}
.panel {
  width: min(400px, 100%);
  max-height: calc(100vh - 32px);
  overflow-y: auto;
  padding: 18px 20px 20px;
  border-radius: 16px;
  background:
    linear-gradient(160deg, rgba(255, 255, 255, 0.05), transparent 40%),
    #1d2a22;
  box-shadow:
    0 20px 50px rgba(0, 0, 0, 0.55),
    0 0 0 2px #c9a24e,
    0 0 0 6px rgba(30, 20, 8, 0.8);
  color: #f4ead2;
  text-align: center;
}
header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  text-align: left;
}
h2 {
  margin: 0;
  font-size: 20px;
  letter-spacing: 0.1em;
  color: #fff6dc;
}
.x {
  background: transparent;
  border: none;
  color: #e6c878;
  cursor: pointer;
}
.names {
  list-style: none;
  padding: 0;
  margin: 16px 0 4px;
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  gap: 8px 16px;
  color: #ffe9b0;
  font-size: 16px;
}
.empty {
  margin: 18px 0 6px;
  color: #e3d8bd;
}
.hint {
  font-size: 12px;
  color: #a99f86;
  margin: 12px 0 14px;
}
.go {
  font-family: inherit;
  font-size: 15px;
  border-radius: 999px;
  padding: 9px 22px;
  cursor: pointer;
  border: 1px solid #e6c878;
  background: linear-gradient(#f4d983, #c9973a);
  color: #2a1d08;
  font-weight: 700;
}
</style>
