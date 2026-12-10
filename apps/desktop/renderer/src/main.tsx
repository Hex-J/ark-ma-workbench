import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { bootstrap } from './api';
import { App } from './App';
import './styles.css';

const root = createRoot(document.getElementById('root')!);

bootstrap()
  .then(() =>
    root.render(
      <StrictMode>
        <App />
      </StrictMode>,
    ),
  )
  .catch((e: unknown) => {
    root.render(
      <div className="fatal">
        <strong>Workbench failed to start</strong>
        <pre className="mono">{e instanceof Error ? e.message : String(e)}</pre>
      </div>,
    );
  });
