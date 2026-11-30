import React from "react";
import { BrowserRouter as Router, Routes, Route, Navigate } from "react-router-dom";

import Login from "./pages/Login";
import PublicTracking from "./pages/PublicTracking";
import ForcedPasswordChange from "./pages/ForcedPasswordChange";
import Dashboard from "./pages/Dashboard";
import AdminHome from "./pages/HomeAdmin";
import HomeDriver from "./pages/HomeDriver";
import DriverDeliveries from "./pages/DriverDeliveries";
import DriverPickups from "./pages/DriverPickups";
import DriverProfile from "./pages/DriverProfile";
import SellerHome from "./pages/SellerHome";
import SellerDeliveries from "./pages/SellerDeliveries";
import SellerDeliveryCreate from "./pages/SellerDeliveryCreate";
import Totales from "./pages/Totales";
import Stores from "./pages/Stores";
import PriceLists from "./pages/PriceLists";
import ZonesPage from "./pages/ZonesPage";
import WarehousesPage from "./pages/WarehousesPage";
import Users from "./pages/Users";
import ManualLoad from "./pages/ManualLoad";
import Deliveries from "./pages/Deliveries";
import EnviosLegacy from "./pages/EnviosLegacy";
import LiquidacionesClientes from "./pages/LiquidacionesClientes";
import LiquidacionesChoferes from "./pages/LiquidacionesChoferes";
import LiquidacionesDashboard from "./pages/LiquidacionesDashboard";
import LiquidacionesHistorial from "./pages/LiquidacionesHistorial";
import ReportesOperativos from "./pages/ReportesOperativos";
import DeliveriesLoad from "./pages/DeliveriesLoad";
import EtiquetasImpresion from "./pages/EtiquetasImpresion";
import EstadoEnvios from "./pages/EstadoEnvios";
import LynxPack from "./pages/LynxPack";
import Performance from "./pages/Performance";
import ControlTower from "./pages/ControlTower";
import RoutesPage from "./pages/RoutesPage";
import ColectasFijasPage from "./pages/ColectasFijasPage";
import ColectasPage from "./pages/ColectasPage";
import ColectasEnVivoPage from "./pages/ColectasEnVivoPage";
import ShelvesPage from "./pages/ShelvesPage";
import PlantaPage from "./pages/PlantaPage";
import BaulPage from "./pages/BaulPage";
import MapaChoferesPage from "./pages/MapaChoferesPage";
import OperacionPage from "./pages/OperacionPage";
import TurboConfigPage from "./pages/TurboConfigPage";
import TurboDispatchesPage from "./pages/TurboDispatchesPage";
import TurboVivoPage from "./pages/TurboVivoPage";
import LightdataMonitorPage from "./pages/LightdataMonitorPage";
import FeedbackPage from "./pages/FeedbackPage";
import AsistentePage from "./pages/AsistentePage";
import MensajesPage from "./pages/MensajesPage";
import ChatConfigPage from "./pages/ChatConfigPage";

import AdminLayout from "./Layouts/AdminLayout";
import DriverLayout from "./Layouts/DriverLayout";
import SellerLayout from "./Layouts/SellerLayout";
import ProtectedRoute from "./components/auth/ProtectedRoute";
import RequirePermission from "./components/auth/RequirePermission";
import RolesPage from "./pages/RolesPage";


function App() {
  return (
    <Router>
      <Routes>
        <Route path="/" element={<Login />} />
        {/* Tracking público: única ruta además de "/" sin ProtectedRoute; la
            abre el destinatario de un envío desde el enlace del vendedor. */}
        <Route path="/track/:token" element={<PublicTracking />} />

        {/* Ver informe "LYNX — Fase 1.2.9": sin allowedRoles — cualquier rol
            autenticado puede (y, si mustChangePassword es true, DEBE) caer
            acá. ProtectedRoute es quien la excluye de su propio chequeo. */}
        <Route element={<ProtectedRoute />}>
          <Route path="/cambiar-password" element={<ForcedPasswordChange />} />
        </Route>

        <Route element={<ProtectedRoute allowedRoles={["ADMIN"]} />}>
          <Route path="/admin" element={<AdminLayout />}>
            <Route index element={<AdminHome />} />

            {/* La lista de envíos pide envios.ver (delivery.js usa can()); cargar,
                etiquetas y cotizar siguen abiertas a cualquier administrador. */}
            <Route element={<RequirePermission permission="envios.ver" />}>
              <Route path="envios" element={<Deliveries />} />
              <Route path="envios/legacy" element={<EnviosLegacy />} />
            </Route>
            <Route element={<RequirePermission permission="envios.cargar" />}>
              <Route path="envios/carga" element={<DeliveriesLoad />} />
              <Route path="envios/etiquetas" element={<EtiquetasImpresion />} />
            </Route>
            <Route element={<RequirePermission permission="envios.estado" />}>
              <Route path="envios/estado" element={<EstadoEnvios />} />
            </Route>
            {/* Liquidaciones entra solo para ver los Cobros a revisar (auditoría 19-nov, PAN-07). */}
            <Route element={<RequirePermission permission={["envios.lynxpack", "liquidaciones.ver", "liquidaciones.gestionar"]} />}>
              <Route path="envios/lynxpack" element={<LynxPack />} />
            </Route>

            {/* Recorridos y Colectas ya se abren por permiso (current/routes/routes.js
                pide el del tipo de recorrido). Quien tiene db_access los conserva. */}
            <Route element={<RequirePermission permission="recorridos.ver" />}>
              <Route path="recorridos" element={<RoutesPage />} />
            </Route>
            <Route element={<RequirePermission permission="colectas.fijas" />}>
              <Route path="recorridos/fijas" element={<ColectasFijasPage />} />
            </Route>
            <Route path="envios/rutear" element={<Navigate to="/admin/recorridos" replace />} />

            {/* Módulo Colectas: pide colectas.ver (colectas.gestionar lo trae);
                /v2/route-templates y las colectas de /v2/routes piden lo mismo. */}
            <Route element={<RequirePermission permission="colectas.ver" />}>
              <Route path="colectas" element={<ColectasPage />} />
              <Route path="colectas/en-vivo" element={<ColectasEnVivoPage />} />
            </Route>

            {/* Depósito por permisos: Planta y Estanterías piden deposito.ver
                (recibir y administrar lo traen); Baúl, deposito.baul. Lo que
                cada uno puede hacer adentro lo decide su permiso. */}
            <Route element={<RequirePermission permission="deposito.ver" />}>
              <Route path="deposito/planta" element={<PlantaPage />} />
              <Route path="deposito/estanterias" element={<ShelvesPage />} />
            </Route>
            <Route element={<RequirePermission permission="deposito.baul" />}>
              <Route path="deposito/baul" element={<BaulPage />} />
            </Route>
            {/* Operación en vivo ya se abre por permiso (driver/locations.js,
                ops/day.js y la Torre de control usan can()). El GPS de todos
                los choferes no es para cualquier ADMIN; quien tiene db_access
                conserva los dos permisos. */}
            <Route element={<RequirePermission permission="choferes.ver_mapa" />}>
              <Route path="choferes/mapa" element={<MapaChoferesPage />} />
            </Route>
            <Route element={<RequirePermission permission="operacion.ver" />}>
              <Route path="operacion" element={<OperacionPage />} />
            </Route>
            {/* Turbo ya se abre por permiso (server/current/turbo/turbo.js usa can()).
                Quien tiene db_access conserva los tres. */}
            <Route element={<RequirePermission permission="turbo.ver" />}>
              <Route path="turbo/hoy" element={<TurboVivoPage />} />
            </Route>
            <Route element={<RequirePermission permission="turbo.despachar" />}>
              <Route path="turbo/despachos" element={<TurboDispatchesPage />} />
            </Route>
            <Route element={<RequirePermission permission="turbo.configurar" />}>
              <Route path="turbo/config" element={<TurboConfigPage />} />
            </Route>

            <Route element={<RequirePermission permission="performance.ver" />}>
              <Route path="performance" element={<Performance />} />
            </Route>
            <Route element={<RequirePermission permission="operacion.ver" />}>
              <Route path="torre-control" element={<ControlTower />} />
            </Route>

            {/* Liquidaciones y Reportes ya se abren por permiso. */}
            <Route element={<RequirePermission permission="liquidaciones.ver" />}>
              <Route path="liquidaciones/dashboard" element={<LiquidacionesDashboard />} />
              <Route path="liquidaciones/historial" element={<LiquidacionesHistorial />} />
              <Route path="liquidaciones/clientes" element={<LiquidacionesClientes />} />
              <Route path="liquidaciones/choferes" element={<LiquidacionesChoferes />} />
            </Route>
            {/* Carga manual y Totales (incluye Reset DB) piden db_access en
                el backend (server/legacy/utils.js), no finance_access —
                aunque viven en la sección "Liquidaciones" del Sidebar, ver
                informe "LYNX — Fase 1.2A". Antes de este cambio quedaban
                fuera de cualquier guard de ruta. */}
            <Route element={<RequirePermission permission="liquidaciones.gestionar" />}>
              <Route path="liquidaciones/carga-manual" element={<ManualLoad />} />
              <Route path="liquidaciones/totales" element={<Totales />} />
              <Route path="totales" element={<Totales />} />
            </Route>

            <Route element={<RequirePermission permission="reportes.ver" />}>
              <Route path="reportes-operativos" element={<ReportesOperativos />} />
            </Route>

            {/* Configuración: cada pantalla se abre con su permiso. */}
            <Route element={<RequirePermission permission="tiendas.gestionar" />}>
              <Route path="stores" element={<Stores />} />
            </Route>
            <Route element={<RequirePermission permission="precios.gestionar" />}>
              <Route path="sistema/listas-de-precios" element={<PriceLists />} />
            </Route>
            <Route element={<RequirePermission permission="zonas.gestionar" />}>
              <Route path="sistema/zonas" element={<ZonesPage />} />
            </Route>
            <Route element={<RequirePermission permission="depositos.gestionar" />}>
              <Route path="sistema/warehouses" element={<WarehousesPage />} />
            </Route>
            <Route element={<RequirePermission permission="sistema.monitoreo" />}>
              <Route path="sistema/lightdata" element={<LightdataMonitorPage />} />
              <Route path="sistema/sugerencias" element={<FeedbackPage />} />
            </Route>
            <Route element={<RequirePermission permission="asistente.gestionar" />}>
              <Route path="sistema/asistente" element={<AsistentePage />} />
            </Route>
            <Route element={<RequirePermission permission={["usuarios.choferes", "usuarios.vendedores", "usuarios.administradores"]} />}>
              <Route path="users" element={<Users />} />
            </Route>
            {/* Roles: dar accesos es un permiso aparte de administrar usuarios. */}
            <Route element={<RequirePermission permission="usuarios.accesos" />}>
              <Route path="sistema/roles" element={<RolesPage />} />
            </Route>

            {/* Chat interno: fuera de los permisos a propósito. Sus permisos
                salen de los grupos del chat y los valida el servidor en cada
                pedido (server/current/chat/chatAccess.js). */}
            <Route path="mensajes" element={<MensajesPage />} />
            <Route path="sistema/chat" element={<ChatConfigPage />} />

            <Route path="dashboard" element={<Dashboard />} />
          </Route>
        </Route>

        <Route element={<ProtectedRoute allowedRoles={["DRIVER"]} />}>
          <Route path="/driver" element={<DriverLayout />}>
            <Route index element={<HomeDriver />} />
            <Route path="deliveries" element={<DriverDeliveries />} />
            <Route path="pickups" element={<DriverPickups />} />
            <Route path="profile" element={<DriverProfile />} />
          </Route>
        </Route>

        <Route element={<ProtectedRoute allowedRoles={["SELLER"]} />}>
          <Route path="/seller" element={<SellerLayout />}>
            <Route index element={<SellerHome />} />
            <Route path="envios" element={<SellerDeliveries />} />
            <Route path="envios/nuevo" element={<SellerDeliveryCreate />} />
            <Route path="envios/impresion" element={<EtiquetasImpresion />} />
            {/* Chat de sus tiendas con el equipo de Lynx (lo valida el servidor). */}
            <Route path="mensajes" element={<MensajesPage area="seller" />} />
          </Route>
        </Route>

        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </Router>
  );
}

export default App;