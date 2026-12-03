import { createFileRoute } from '@tanstack/react-router';

export const Route = createFileRoute('/api/boom')({
  server: {
    handlers: {
      GET: () => {
        throw new Error('server route failed');
      },
    },
  },
});
