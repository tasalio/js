import { Link } from 'react-router';
import { track } from '@tasalio/react-router/client';

export default function Home() {
  return (
    <main>
      <button id="like" onClick={() => track('liked', { item: 'home' })}>Like</button>
      <Link id="user" to="/users/3">User 3</Link>
    </main>
  );
}
