# Configuración

En Ajustes, Configuración, están las pantallas que se tocan poco. Cada una pide su propio permiso. Si no la ves, pedísela a un Administrador Total.

## Usuarios

En «Usuarios» se crean y editan los usuarios: administración (usan el panel de Lynx), sellers (usan el panel de su tienda) y choferes (usan la app). Choferes, vendedores y usuarios internos son tres permisos distintos.

1. Para crear uno, tocá «Nuevo usuario», elegí el rol y completá los datos. Un chofer pide, entre otros, DNI, vehículo y tarifa. Un seller pide razón social, CUIT y condición IVA.
2. Para buscar, usá «Buscar por usuario, nombre, email o teléfono». Con «Limpiar filtros» volvés a la lista completa.
3. Para cambiar una contraseña, usá «Resetear clave» en la lista. Le da una clave temporal que tiene que cambiar al entrar. La clave no se vuelve a mostrar: si se pierde, hay que resetearla de nuevo.

Usuarios internos:

- Un usuario interno se crea sin accesos. Sus roles y su depósito los asigna después alguien con el permiso para dar accesos.
- «Depósito asignado» es dónde recibe y carga el Baúl esa persona, si tiene un rol que se lo permita.
- Si dice «Este usuario no tiene ficha de administrador: sin ficha, sus roles no valen.», hace falta crearle la ficha.

Choferes: en el detalle del chofer, en Seguridad, está «Habilitado para Turbo». Cambiar sus datos de cobro (CBU, alias, comisión, tarifa) es un permiso aparte.

## Roles

Un rol es un paquete de permisos. Pide el permiso de dar accesos, que tiene el Administrador Total.

1. Tocá «Nuevo rol», ponele un nombre y una descripción, y marcá sus permisos.
2. Para dárselo a alguien, elegí la persona en «Elegir persona…» y tocá «Darle el rol».

Una persona puede tener varios roles: cada uno suma permisos. Un rol del sistema no cambia sus permisos, solo el nombre y la descripción. No podés dar un permiso que vos no tenés.

## Tiendas

En «Tiendas» se crean y editan las tiendas: datos generales, tarifa, «Horarios de colecta», «Envíos Turbo», sellers vinculados y cuentas de e-commerce.

- Con «Nueva tienda» creás una. Con «Editar tienda» la cambiás.
- «Ubicación de la tienda»: hacé clic en el mapa o arrastrá el pin para ajustarla.
- Los horarios de corte de la tienda se cargan acá y los usan las colectas.
- Vincular vendedores lo hace quien administra vendedores. El token de la API externa y desvincular Mercado Libre son otro permiso.

## Listas de precios

En «Listas de precios» están las tarifas, separadas para tiendas y para choferes, con cobertura por código postal o por zona. Tocá «Nueva lista», cargá los valores por tramo (GBA 1, GBA 2, GBA 3) y, si aplica, el precio Turbo y el Premio Elite. Los códigos postales van de 4 dígitos separados por coma.

## Zonas

En «Zonas» se definen las zonas con sus códigos postales y, si querés, polígonos en el mapa. Los «Choferes habituales (opcional)» son quienes suelen repartir esa zona: no asignan nada solos, se sugieren al armar el reparto. Una zona se vincula desde Estanterías o desde Listas de precios.

## Depósitos

En «Depósitos» se crean los depósitos: Crossdock (depósito operativo, clasificación y despacho) o Dropoff (receptoría, que después retira un chofer). Con «Geolocalizar Warehouse» se carga su ubicación. Los pickers se asignan desde Usuarios.

## Turbo

Es la configuración de Turbo: despacho automático, anillos, franjas y choferes asignados por tienda. Está explicada en el instructivo de Turbo.

## Integraciones

«LightData → Current» muestra los envíos de tiendas sin Mercado Libre conectado que se traen de LightData. Ves las últimas pasadas, lo que entró en las últimas 24 horas y lo que queda «Para revisar». Si LightData no informa la tienda, el envío hay que asociarlo a una.

## Sugerencias y errores

Acá llegan las sugerencias y los errores que manda la gente con el botón «Sugerencias y errores». Filtrá por «Solo errores» o «Solo sugerencias», mirá la captura y dejá una «Nota interna» con qué se hizo.

## Asistente y Chat interno

«Asistente» (qué sabe el asistente) y «Chat interno» (equipo, asignaciones y vencimiento de los mensajes) los maneja el Administrador Total.
