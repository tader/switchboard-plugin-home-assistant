---
title: Connecting Home Assistant
services: [home-assistant]
---

# Connecting Home Assistant

Use Switchboard with isolated connection profiles. An administrator chooses how users may reach Home Assistant under **Plugins → Review plugin access**.

- To restrict access to specific public HTTPS servers, enter exact origins such as `https://home.example.org` and clear both optional permissions.
- For a server on your local network, enable **local**. Prefer HTTPS. A local HTTP server receives credentials and device data in plain text.
- Enable **internet** only if connection owners may enter other public HTTPS servers.

In **Connections**, choose Home Assistant and the sign-in method for your server’s network. Enter the URL as Switchboard reaches it. For browser sign-in, your browser must also reach this URL. A long-lived access token can be created on your Home Assistant profile under **Security**.

Switchboard checks the server configuration, handles tokens and authenticates WebSockets. The isolated plugin sees the configuration response and can send and read messages after authentication. API clients may control devices, modify dashboards or use the raw WebSocket proxy with your account’s privileges.

## Upgrading

Keep existing connections and back up the data directory and encryption key. After approving the new access, the administrator can migrate eligible credentials offline using the original server URL and method. Choose the mode that matches the approved network. If the original target is unavailable or cannot be verified, create a new connection.
