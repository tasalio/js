export default defineNuxtConfig({
  modules: ['@tasalio/nuxt'],
  runtimeConfig: { public: { tasalio: { filterBots: false, flushIntervalMs: 500, replay: { sampleRate: 1 }, webVitals: true } } },
});
