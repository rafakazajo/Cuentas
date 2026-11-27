# Cuentas

Aplicación web progresiva (PWA) para controlar gastos pendientes de reponer en varias cuentas bancarias, con reparto automático de ingresos en orden FIFO.

Nace como sustituto de una hoja de Excel: mantiene sus mismos cálculos, pero con una interfaz pensada para usarse desde el móvil.

## Características

- **Gastos e ingresos** en dos monedas independientes: EUR (€) y KZT (₸).
- **Reparto FIFO**: los ingresos cubren los gastos desde el más antiguo al más reciente.
- **Puntos de control automáticos**: para cada ingreso indica en qué gasto se quedó y cuánto faltaba de él.
- **Estado de cada gasto**: repuesto, parcialmente cubierto (cuánto está cubierto y cuánto falta) o pendiente, con barra de progreso.
- **Pagar lo que falta**: registra con un toque el pago del resto de un gasto (o de todo lo pendiente hasta él), sin hacer restas a mano. También hay importes rápidos al añadir un ingreso.
- **Resumen**: pendiente total, porcentaje repuesto, ingresos sin asignar y pendiente por cuenta.
- **Gastos repetitivos**:
  - Sugerencias con los conceptos más usados (rellenan importe y cuenta con un toque).
  - Duplicar uno o varios movimientos.
  - Copiar y pegar movimientos con la fecha de hoy, la original u otra.
  - "Guardar y añadir otro" para introducir varios seguidos.
- **Selección múltiple** con pulsación larga: copiar, duplicar o borrar en bloque.
- **Deshacer** después de borrar, pegar, importar o restaurar.
- **Búsqueda y filtros** por estado y por cuenta; gastos agrupados por mes.
- **Importar y exportar Excel** (`.xlsx`) y **copias de seguridad** en JSON.
- **Pegar filas copiadas desde Excel** (fecha, concepto, importe, cuenta).
- **Cuentas configurables**: añadir, renombrar (actualiza sus gastos) y quitar.
- **Modo claro y oscuro** (automático o manual).
- **Funciona sin conexión** y se puede instalar como una app.

## Tecnologías

- HTML, CSS y JavaScript sin frameworks ni proceso de compilación.
- Service worker y Web App Manifest para la instalación y el modo sin conexión.
- `localStorage` para guardar los datos en el propio dispositivo.
- [SheetJS](https://sheetjs.com/) 0.18.5 (build `mini`) para leer y escribir archivos Excel.

## Estructura

```
cuentas/
├── index.html              Estructura de la página
├── styles.css              Estilos y temas claro/oscuro
├── app.js                  Lógica: datos, cálculos, vistas, importar/exportar
├── sw.js                   Service worker (caché para uso sin conexión)
├── manifest.webmanifest    Datos para instalar la app
├── icons/                  Iconos de la app (SVG y PNG)
├── vendor/
│   ├── xlsx.mini.min.js    SheetJS
│   └── LICENSE-sheetjs.txt Licencia de SheetJS (Apache 2.0)
├── LICENSE
└── README.md
```

## Cálculos

Son los mismos que tenía la hoja de Excel original:

| Concepto | Cálculo |
|---|---|
| Repuesto de un gasto | `MAX(0, MIN(importe, total_ingresos - suma_de_gastos_anteriores))` |
| Pendiente de un gasto | `importe - repuesto` |
| Pendiente total | `total_gastos - MIN(total_ingresos, total_gastos)` |
| Ingresos sin asignar | `MAX(0, total_ingresos - total_gastos)` |
| Punto de control | Lo que faltaba por cubrir del gasto en el que termina cada ingreso |

Detalles:

- Cada moneda tiene sus propios ingresos: los ingresos en EUR nunca cubren gastos en KZT, y al revés.
- El orden FIFO es por fecha y, si dos movimientos tienen la misma fecha, por el orden en que se crearon.
- Los importes se guardan como enteros en céntimos para evitar errores de redondeo de coma flotante.

## Uso en local

Hace falta servir los archivos con un servidor web; abrir `index.html` directamente no activa el service worker. Con Python:

```bash
python -m http.server 8000
```

Después abre `http://localhost:8000` en el navegador.

## Publicación con GitHub Pages

1. Sube el contenido de esta carpeta a la raíz de un repositorio público.
2. En el repositorio: **Settings → Pages → Deploy from a branch**, rama `main`, carpeta `/ (root)`.
3. La app quedará disponible en `https://<usuario>.github.io/<repositorio>/`.

La instalación como app requiere HTTPS, que GitHub Pages ya proporciona.

## Instalación en el móvil

- **Android (Chrome):** abre la URL, menú ⋮ → **Instalar aplicación**.
- **iPhone (Safari):** abre la URL, botón Compartir → **Añadir a pantalla de inicio**.

## Datos y copias de seguridad

Los datos se guardan **solo en el navegador del dispositivo** donde se usa la app. No se envían a ningún servidor.

Por eso se pierden si se borran los datos del navegador o se desinstala la app. Conviene exportar de vez en cuando desde **Ajustes**:

- **Copia de seguridad (.json):** guarda todo y se puede restaurar en la app.
- **Exportar a Excel (.xlsx):** incluye repuesto, pendiente y puntos de control.

### Importar desde el Excel original

**Ajustes → Importar Excel** lee un archivo con estas hojas:

| Hoja | Columnas |
|---|---|
| `EUR` | Fecha, Concepto, Importe, Cuenta |
| `KZT` | Fecha, Concepto, Importe, Cuenta, Repuesto inicial |
| `Ingresos` | Fecha, Importe (EUR) |

El "Repuesto inicial" de la hoja KZT se convierte en un ingreso en KZT, ya que en la app los gastos de cada moneda se cubren con ingresos de esa misma moneda.

## Actualizar la app publicada

1. Modifica los archivos y súbelos al repositorio.
2. Cambia el valor de `VERSION` en `sw.js` (por ejemplo, de `cuentas-v1` a `cuentas-v2`). Así el móvil descarta la versión guardada en caché.

## Licencia

Este proyecto se distribuye bajo la licencia MIT. Consulta el archivo [LICENSE](LICENSE).

SheetJS se distribuye bajo la licencia Apache 2.0; su texto está en [vendor/LICENSE-sheetjs.txt](vendor/LICENSE-sheetjs.txt).
