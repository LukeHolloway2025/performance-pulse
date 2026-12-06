import React from 'react'
import ReactDOM from 'react-dom/client'
import App from './App.tsx'
import './index.css'
import { AuthProvider } from './authContext'
import authService from './authService'

// Pick up a hand-off from the Academy (#a2code=…) before anything renders, so
// AuthProvider already sees the session it stores.
await authService.pickUpHandoff()

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <AuthProvider>
      <App />
    </AuthProvider>
  </React.StrictMode>,
)