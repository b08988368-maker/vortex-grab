import React from 'react';
import ReactDOM from 'react-dom/client';
import { MotionConfig } from 'framer-motion';
import App from './App';
import ConfirmPromptWindow from './components/ConfirmPromptWindow';
import DownloadCompleteWindow from './components/DownloadCompleteWindow';
import './index.css';

/** Parse `#/confirm?id=...` / `#/complete?id=...` into a route + params. */
function readRoute(): { name: string; id: string | null } {
  const raw = window.location.hash.replace(/^#\/?/, '');
  if (!raw) return { name: 'main', id: null };
  const [pathPart, queryPart] = raw.split('?');
  const name = (pathPart || 'main').replace(/\/$/, '');
  let id: string | null = null;
  if (queryPart) {
    for (const pair of queryPart.split('&')) {
      const [key, value] = pair.split('=');
      if (key === 'id' && value) {
        try {
          id = decodeURIComponent(value);
        } catch {
          id = value;
        }
      }
    }
  }
  return { name: name || 'main', id };
}

function Root() {
  const [route, setRoute] = React.useState(readRoute);

  React.useEffect(() => {
    const onHashChange = () => setRoute(readRoute());
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, []);

  if (route.name === 'confirm') {
    return <ConfirmPromptWindow promptId={route.id ?? ''} />;
  }
  if (route.name === 'complete') {
    return <DownloadCompleteWindow downloadId={route.id ?? ''} />;
  }
  return <App />;
}

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    {/* Windows "show animations" / reduced-motion must never disable the AMG motion. */}
    <MotionConfig reducedMotion="never">
      <Root />
    </MotionConfig>
  </React.StrictMode>
);
