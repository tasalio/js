<script>
  let { params } = $props();
</script>

<button id="crash" onclick={() => { throw new Error('client exploded'); }}>Crash {params.id}</button>
<a id="broken" href="/broken">Broken</a>
