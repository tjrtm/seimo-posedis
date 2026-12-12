import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App.jsx';
import './index.css';
// Registers window.SeimasTalkingHead (WebGL head, lazy-loaded) before the legacy controller starts.
import './face3d/register.js';

ReactDOM.createRoot(document.getElementById('root')).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
