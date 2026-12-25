import React from 'react'
import ReactDOM from 'react-dom/client'
import { BrowserRouter } from 'react-router-dom'
import App from './App'
import { setDevice } from './api'
import Landing from './pages/Landing'
import './styles.css'

// /d/<device>/...  -> the management app of one device (its own router basename)
// anything else    -> the landing page with the device tree
const m = location.pathname.match(/^\/d\/([^/]+)/)
const root = ReactDOM.createRoot(document.getElementById('root')!)
if (m) {
  setDevice(decodeURIComponent(m[1]))
  root.render(
    <React.StrictMode>
      <BrowserRouter basename={`/d/${m[1]}`}>
        <App />
      </BrowserRouter>
    </React.StrictMode>,
  )
} else {
  root.render(
    <React.StrictMode>
      <BrowserRouter>
        <Landing />
      </BrowserRouter>
    </React.StrictMode>,
  )
}
