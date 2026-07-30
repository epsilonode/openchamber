import net from 'node:net';

import { IS_WIN } from '../platform.js';

export const createServerStartupRuntime = (dependencies) => {
  const {
    process,
    crypto,
    server,
    normalizeTunnelBootstrapTtlMs,
    readSettingsFromDiskMigrated,
    tunnelAuthController,
    startTunnelWithNormalizedRequest,
    gracefulShutdown,
    getSignalsAttached,
    setSignalsAttached,
    syncToHmrState,
    TUNNEL_MODE_QUICK,
    TUNNEL_MODE_MANAGED_LOCAL,
    TUNNEL_MODE_MANAGED_REMOTE,
  } = dependencies;

  const waitForPortRelease = (port, timeoutMs, hostname = '127.0.0.1') => {
    if (!port) {
      return Promise.resolve(true);
    }

    const probeHost = !hostname || hostname === '0.0.0.0' || hostname === '::' || hostname === '[::]'
      ? '127.0.0.1'
      : hostname;
    const deadline = Date.now() + timeoutMs;

    return new Promise((resolve) => {
      const attempt = () => {
        const socket = net.connect({ port, host: probeHost });
        let settled = false;

        const finish = (released) => {
          if (settled) return;
          settled = true;
          socket.removeAllListeners();
          socket.destroy();
          if (released || Date.now() >= deadline) {
            resolve(released);
            return;
          }
          setTimeout(attempt, 150);
        };

        socket.once('connect', () => finish(false));
        socket.once('timeout', () => finish(true));
        socket.once('error', (error) => {
          if (error && typeof error === 'object' && (error.code === 'ECONNREFUSED' || error.code === 'EHOSTUNREACH')) {
            finish(true);
            return;
          }
          finish(false);
        });
        socket.setTimeout(500);
      };

      attempt();
    });
  };

  const startListening = ({ port, bindHost, startupTunnelRequest, onTunnelReady }) => {
    let activePort = port;

    return new Promise((resolve, reject) => {
      const onError = (error) => {
        server.off('listening', onListening);
        server.off('error', onError);
        reject(error);
      };

      const onListening = async () => {
        server.off('error', onError);
        const addressInfo = server.address();
        activePort = typeof addressInfo === 'object' && addressInfo ? addressInfo.port : port;

        try {
          process.send?.({ type: 'openchamber:ready', port: activePort });
        } catch {
          // ignore
        }

        const displayHost = (bindHost === '0.0.0.0' || bindHost === '::' || bindHost === '[::]')
          ? 'localhost'
          : (bindHost.includes(':') ? `[${bindHost}]` : bindHost);
        console.log(`OpenChamber server listening on ${bindHost}:${activePort}`);
        console.log(`Health check: http://${displayHost}:${activePort}/health`);
        console.log(`Web interface: http://${displayHost}:${activePort}`);

        if (startupTunnelRequest) {
          const startupModeLabel = startupTunnelRequest.mode === TUNNEL_MODE_QUICK
            ? 'Quick Tunnel'
            : (startupTunnelRequest.mode === TUNNEL_MODE_MANAGED_LOCAL
              ? 'Managed Local Tunnel'
              : (startupTunnelRequest.mode === TUNNEL_MODE_MANAGED_REMOTE ? 'Managed Remote Tunnel' : 'Tunnel'));
          console.log(`\nInitializing ${startupModeLabel} for provider '${startupTunnelRequest.provider}'...`);
          try {
            const { publicUrl, mode } = await startTunnelWithNormalizedRequest({
              provider: startupTunnelRequest.provider,
              mode: startupTunnelRequest.mode,
              intent: startupTunnelRequest.intent,
              hostname: startupTunnelRequest.hostname,
              token: startupTunnelRequest.token,
              configPath: startupTunnelRequest.configPath,
              selectedPresetId: '',
              selectedPresetName: '',
            });
            if (publicUrl) {
              tunnelAuthController.setActiveTunnel({
                tunnelId: crypto.randomUUID(),
                publicUrl,
                mode,
              });
              const settings = await readSettingsFromDiskMigrated();
              const bootstrapTtlMs = settings?.tunnelBootstrapTtlMs === null
                ? null
                : normalizeTunnelBootstrapTtlMs(settings?.tunnelBootstrapTtlMs);
              const bootstrapToken = tunnelAuthController.issueBootstrapToken({ ttlMs: bootstrapTtlMs });
              const connectUrl = `${publicUrl.replace(/\/$/, '')}/connect?t=${encodeURIComponent(bootstrapToken.token)}`;
              if (onTunnelReady) {
                onTunnelReady(publicUrl, connectUrl);
              } else {
                console.log(`\n🌐 Tunnel URL: ${connectUrl}`);
                console.log('🔑 One-time connect link (expires after first use)\n');
              }
            } else if (onTunnelReady) {
              onTunnelReady(publicUrl, null);
            }
          } catch (error) {
            console.error(`Failed to start tunnel: ${error.message}`);
            console.log('Continuing without tunnel...');
          }
        }

        resolve({ activePort });
      };

      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(port, bindHost);
    });
  };

  const resolveBindHost = (host) =>
    host
    || (typeof process.env.OPENCHAMBER_HOST === 'string' && process.env.OPENCHAMBER_HOST.trim().length > 0
      ? process.env.OPENCHAMBER_HOST.trim()
      : '127.0.0.1');

  const startListeningAndMaybeTunnel = async ({
    port,
    bindHost,
    startupTunnelRequest,
    onTunnelReady,
  }) => {
    let activePort = port;
    let cleanupAttempted = false;

    while (true) {
      try {
        const startupResult = await startListening({ port, bindHost, startupTunnelRequest, onTunnelReady });
        activePort = startupResult.activePort;
        break;
      } catch (error) {
        const isPortInUse = error && typeof error === 'object' && error.code === 'EADDRINUSE';
        if (!IS_WIN || cleanupAttempted || !isPortInUse || !port || port <= 0) {
          throw error;
        }

        cleanupAttempted = true;
        console.warn(`Port ${port} is busy on Windows; waiting briefly for release before retrying`);
        if (!(await waitForPortRelease(port, 1500, bindHost))) {
          throw error;
        }
      }
    }

    return { activePort };
  };

  const attachProcessHandlers = ({ attachSignals }) => {
    if (attachSignals && !getSignalsAttached()) {
      const handleSignal = async () => {
        await gracefulShutdown();
      };
      process.on('SIGTERM', handleSignal);
      process.on('SIGINT', handleSignal);
      process.on('SIGQUIT', handleSignal);
      setSignalsAttached(true);
      syncToHmrState();
    }

    process.on('unhandledRejection', (reason, promise) => {
      console.error('Unhandled Rejection at:', promise, 'reason:', reason);
    });

    process.on('uncaughtException', (error) => {
      console.error('Uncaught Exception:', error);
      gracefulShutdown();
    });
  };

  return {
    resolveBindHost,
    startListeningAndMaybeTunnel,
    attachProcessHandlers,
  };
};
