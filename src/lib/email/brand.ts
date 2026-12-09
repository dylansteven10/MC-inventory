/**
 * Marca UX Technology — Manual de Manejo de Marca.
 *
 * Fuente: `UX Technology Manual Manejo de Marca.pdf`.
 * Tagline: "La experiencia más allá de los límites".
 *
 * Paleta:
 *   Morado UX   #561EEA  (primario: headers, títulos, botones)
 *   Magenta UX  #E152AE  (secundario: acentos, badges, enlaces)
 *   Naranja Peach #E9AF78 (acento: callouts, destacados)
 *   Navy UX     #12023C  (fondo oscuro, texto principal)
 *
 * Logo oficial (variante blanca para fondos de marca):
 *   https://sos.ux.technology/pics/logos/logo-GLPI-250-white.png
 *   Se referencia por URL para que se actualice automáticamente si la marca
 *   cambia en el portal. Altura 56px en headers, 32px en footer/firmas.
 *
 * Tipografía: Montserrat (Google Fonts), fallback 'Segoe UI', Arial.
 *
 * Los estilos son inline (compatibles con clientes de correo); el bloque
 * <style> del head importa Montserrat para la vista web.
 */

/** Logo corporativo UX Technology (variante blanca, PNG 250px, fondo transparente). */
export const UX_LOGO_SRC = "https://sos.ux.technology/pics/logos/logo-GLPI-250-white.png";

/** Paleta de marca. */
export const UX = {
  primary: "#561EEA", // Morado UX
  secondary: "#E152AE", // Magenta UX
  accent: "#E9AF78", // Naranja Peach
  dark: "#12023C", // Navy UX

  bg: "#F4F2FA", // Fondo claro (tinte del morado al 5%)
  card: "#FFFFFF", // Tarjetas
  text: "#12023C", // Texto principal (Navy UX)
  muted: "#6B6B8D", // Texto secundario (gris con tinte morado)
  border: "#E0DDED", // Bordes (tinte del morado al 10%)

  green: "#1E8E3E", // Éxito
  red: "#D93025", // Error
  amber: "#F9AB00", // Advertencia

  // Fondos tenues derivados (badges y banners)
  greenBg: "#E8F5EE",
  redBg: "#FCEBEA",
  amberBg: "#FEF3D6",
  accentBg: "#FBF3E7", // Callout peach
  infoBg: "#F0EBFB", // Tinte morado claro (estados neutros)
} as const;

/** Gradientes de marca. */
export const UX_GRADIENTS = {
  main: "linear-gradient(135deg,#561EEA 0%,#E152AE 100%)",
  full: "linear-gradient(135deg,#561EEA 0%,#E152AE 50%,#E9AF78 100%)",
  dark: "linear-gradient(135deg,#12023C 0%,#561EEA 100%)",
} as const;

/** Tipografía de marca con fallbacks. */
export const UX_FONT = "'Montserrat','Segoe UI',Arial,sans-serif";

/** Estilo inline del cuerpo de los informes. */
export const UX_BODY_STYLE =
  "margin:0;padding:0;background:#F4F2FA;font-family:'Montserrat','Segoe UI',Arial,sans-serif;";

/**
 * `<head>` común de los informes: charset, viewport, título, favicon de marca
 * e importación de Montserrat (la vista web la usa; los clientes de correo
 * caen al fallback del stack inline).
 */
export function brandHead(title: string): string {
  return `<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="icon" type="image/png" href="${UX_LOGO_SRC}">
<title>${title}</title>
<style>
@import url('https://fonts.googleapis.com/css2?family=Montserrat:wght@400;600;700&display=swap');
body,table,td,th,p,div,span{font-family:'Montserrat','Segoe UI',Arial,sans-serif;}
</style>`;
}

/**
 * Header de marca: gradiente morado → magenta con el logo blanco (56px) a la
 * izquierda, título y subtítulo alineados a la izquierda, y la fecha a la
 * derecha en un chip translúcido.
 */
export function brandHeader(subtitle: string, dateLabel: string): string {
  return `<tr>
    <td bgcolor="#561EEA" style="background:${UX_GRADIENTS.main};background-color:#561EEA;padding:26px 32px;border-radius:12px 12px 0 0;">
      <table cellpadding="0" cellspacing="0" border="0" width="100%">
        <tr>
          <td style="vertical-align:middle;width:1%;white-space:nowrap;padding-right:18px;">
            <img src="${UX_LOGO_SRC}" alt="UX Technology" height="56" style="display:block;height:56px;">
          </td>
          <td style="vertical-align:middle;text-align:left;">
            <div style="font-size:24px;font-weight:700;color:#ffffff;letter-spacing:-0.5px;">MC Inventory</div>
            <div style="font-size:14px;font-weight:600;color:#F1E9FF;margin-top:3px;">${subtitle}</div>
          </td>
          <td align="right" style="vertical-align:middle;white-space:nowrap;">
            <div style="font-size:13px;font-weight:600;color:#ffffff;background:rgba(255,255,255,0.2);border-radius:9999px;padding:6px 14px;display:inline-block;">${dateLabel}</div>
          </td>
        </tr>
      </table>
    </td>
  </tr>`;
}

/**
 * Footer de marca: gradiente navy → morado con el logo blanco (32px) a la
 * izquierda y la firma de UX Technology a la derecha.
 */
export function brandFooter(dateLabel: string): string {
  return `<tr>
    <td bgcolor="#12023C" style="background:${UX_GRADIENTS.dark};background-color:#12023C;padding:20px 32px;border-radius:0 0 12px 12px;">
      <table cellpadding="0" cellspacing="0" border="0" width="100%">
        <tr>
          <td style="vertical-align:middle;width:1%;white-space:nowrap;padding-right:14px;">
            <img src="${UX_LOGO_SRC}" alt="UX Technology" height="32" style="display:block;height:32px;">
          </td>
          <td align="right" style="vertical-align:middle;text-align:right;">
            <div style="font-size:13px;font-weight:600;color:#ffffff;">UX Technology · MC Inventory</div>
            <div style="font-size:11px;color:#C4B5F0;margin-top:3px;">Informe generado automáticamente · ${dateLabel}</div>
          </td>
        </tr>
      </table>
    </td>
  </tr>`;
}

/**
 * Estilo inline de encabezado de tabla (th) según el manual:
 * fondo morado UX con texto blanco.
 */
export const UX_TH_STYLE =
  "padding:8px 10px;font-size:11px;font-weight:600;color:#ffffff;text-transform:uppercase;letter-spacing:0.5px;border-bottom:1px solid #E0DDED;background:#561EEA;";
