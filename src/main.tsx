import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'

import App from './App'
import { installChunkRecovery } from './lib/chunk-recovery'
import './index.css'

installChunkRecovery()

createRoot(document.getElementById('root') as HTMLElement).render(
  <StrictMode>
    <App />
  </StrictMode>
)
