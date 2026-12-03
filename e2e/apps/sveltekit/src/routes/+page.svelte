<script>
  import { captureMessage, track } from '@tasalio/sveltekit/client';
  let status = $state('');
  async function buy() {
    track('bought', { plan: 'pro' });
    captureMessage('checkout started');
    status = String((await fetch('/api/fail', { method: 'POST' })).status);
  }
</script>

<button id="buy" onclick={buy}>Buy</button>
<a id="user" href="/users/7">User</a>
<p id="status">{status}</p>
