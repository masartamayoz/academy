import React from 'react';
import ReactDOM from 'react-dom/client';
import { BrowserRouter } from 'react-router-dom';
import { Toaster } from 'sonner';
import AppMobile from './AppMobile';
import './index.css';

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <BrowserRouter>
      <AppMobile />
      <Toaster position="top-center" richColors />
    </BrowserRouter>
  </React.StrictMode>
);
