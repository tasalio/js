<script setup lang="ts">
import { captureMessage, track } from '@tasalio/nuxt/client';

const status = ref('');
const broken = ref(false);
async function buy() {
  track('bought', { plan: 'pro' });
  captureMessage('checkout started');
  await $fetch('/api/charge', { method: 'POST' }).catch(() => (status.value = 'failed'));
}
</script>

<template>
  <main>
    <button id="buy" @click="buy">Buy</button>
    <button id="crash" @click="broken = true">Crash</button>
    <p id="status">{{ status }}</p>
    <Broken v-if="broken" />
  </main>
</template>
