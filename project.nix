{
  project = {
    name = "t3code";
    requirements = {
      apnsPrivateKey = {
        kind = "secret";
        description = "APNs signing key used for mobile push notifications";
        required = false;
        realizations = [ "release" ];
      };
    };
    parameters = {
      homeDirectory = {
        description = "Home and default provider working directory";
        required = false;
      };
      t3Home = {
        description = "Persistent T3 Code state directory";
        required = false;
      };
      codexHome = {
        description = "Codex provider state directory";
        required = false;
      };
      apnsKeyId = {
        description = "APNs key identifier";
        required = false;
      };
      apnsTeamId = {
        description = "Apple developer team identifier";
        required = false;
      };
      appIconBadge = {
        description = "The phone's app icon count: own (default), sum with linked environments, or none";
        required = false;
      };
      otlpMetricsUrl = {
        description = "OpenTelemetry metrics endpoint";
        required = false;
      };
      otlpTracesUrl = {
        description = "OpenTelemetry traces endpoint";
        required = false;
      };
      otlpServiceName = {
        description = "OpenTelemetry service identity";
        required = false;
      };
    };
    release = {
      package = "projectRelease";
      action = "web";
      preDeployTasks = {
        "wait-for-idle" = {
          action = "idle";
          failureMode = "defer";
          # Exit 75 (busy or can't tell) defers the release; any other failure rejects it.
          # A release that waited past T3CODE_RELEASE_RESTART_AFTER_HOURS (6 by default) waits up
          # to 10 minutes for running tool calls before it restarts T3 (patches/release-lease.md).
          timeoutSec = 15 * 60;
          # The last resort, for a server that can't answer: past the deadline the release
          # activates although T3 is busy, and the restart interrupts running turns.
          deferDeadlineSec = 24 * 60 * 60;
        };
      };
      health = {
        paths = [ "/healthz" ];
        # The server migrates before it answers health. Large databases need minutes for migrations
        # that scan the event store, and a timeout after a migration commits would roll back to a
        # release that expects the older schema. Activation runs once T3 is idle, or a day after
        # the release was first deferred.
        startupTimeoutSec = 1800;
      };
      ingress = {
        compression = true;
        responseHeaders = {
          "Access-Control-Allow-Private-Network" = "true";
        };
        # How long WebSockets outlive a reload of the host's Caddy, which on srv-2 comes several times an hour. A
        # restarted T3 closes its own at once.
        streamCloseDelaySec = 14400;
      };
    };
  };
}
