import React from "react";
import { Outlet } from "react-router-dom";
// 👇 usa el MISMO navbar que AdminLayout
import MinimalNavbar from "../components/MinimalNavbar"; // ajusta la ruta si en tu proyecto es distinta

const SellerLayout = () => {
  return (
    <div className="min-h-screen bg-gray-900 text-white">
      {/* Top navbar compartido */}
      <MinimalNavbar />

      {/* Contenedor principal SIN sidebar */}
      <main className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-6">
        {/* Grid para cards (si tu página Seller quiere usarlas) */}
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4 mb-6">
          {/*
            👉 Acá podés poner quick-actions como cards del seller.
            Ejemplo:
            <div className="bg-gray-800 rounded-2xl p-4 border border-gray-700 shadow">
              <h3 className="text-lg font-semibold mb-2">Descargar Excel</h3>
              <p className="text-gray-300 text-sm mb-4">Detalle completo con resumen</p>
              <button className="bg-blue-500 text-white font-semibold px-3 py-2 rounded-md hover:brightness-110">
                Descargar
              </button>
            </div>
          */}
        </div>

        {/* Contenido propio de la ruta (tu página Seller actual) */}
        <Outlet />
      </main>
    </div>
  );
};

export default SellerLayout;
