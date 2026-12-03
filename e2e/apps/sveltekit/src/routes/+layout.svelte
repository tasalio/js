<script>
  import { routes } from '@tasalio/sveltekit/client';
  let { children } = $props();
  routes();
</script>

{@render children()}
