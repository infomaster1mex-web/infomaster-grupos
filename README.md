# wa-grupos-publisher

Servicio mínimo para publicar mensajes a grupos de WhatsApp usando Baileys.

## Qué hace

- Conecta una sola sesión de WhatsApp para grupos
- Muestra QR y estado de conexión
- Lista grupos válidos
- Envía texto, imagen o video a grupos
- Permite limpiar sender keys
- Permite reautenticar la sesión

## Endpoints

- `GET /` panel simple con estado y QR
- `GET /status` estado JSON
- `GET /qr` QR en JSON/base64
- `GET /grupos/lista?api_key=...` lista grupos válidos
- `POST /grupos/enviar` enviar a grupos
- `GET /sesion/limpiar-crypto?api_key=...` limpia sender keys y reconecta
- `GET /sesion/reauth?api_key=...` borra auth y pide QR nuevo
- `POST /test/grupos` prueba hasta 3 grupos

## Variables

Copia `.env.example` como base para Railway.

## Body para enviar

```json
{
  "api_key": "cambia_esto",
  "grupo_ids": ["1203...@g.us"],
  "mensaje": "Hola grupo",
  "imagen_base64": "... opcional ...",
  "video_base64": "... opcional ..."
}
```

## Recomendado en Railway

- Monta volumen persistente para `/app/auth_info`
- Variable `GROUP_SEND_TIMEOUT_MS=90000`
- Primer arranque: escanea QR en `/`
