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
          timeoutSec = 30;
          # A thread waiting a day for an answer mustn't hold every release. Past the deadline the
          # release activates although T3 is busy, and the restart interrupts running turns.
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
        streamCloseDelaySec = 300;
      };
    };
  };
}
