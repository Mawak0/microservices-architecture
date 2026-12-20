using System.Collections.Concurrent;
using System.Diagnostics;
using System.Text.Json;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Routing;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;
using Npgsql;

namespace Olympiad.Monitoring;

public sealed record ProbeConfig(string Service, string Profile, string MainTable,
    string Pending, bool Workflows, Func<IServiceProvider, CancellationToken, Task>? CheckStorage);

public sealed record Status(bool Ready, string State, string Reason);

public sealed class RuntimeMonitor(ProbeConfig config, IConfiguration settings, IServiceProvider services,
    ILogger<RuntimeMonitor> logger) : BackgroundService
{
    private readonly Dictionary<string, Chart> charts = new();
    private readonly ConcurrentDictionary<string, long> beats = new();
    private readonly Dictionary<string, DateTimeOffset> warnings = new();
    private readonly HashSet<string> persisted = [];
    private readonly object gate = new();
    private long checkedAt, storageFailure;
    private int total, errors, submissions, probesFailed, recovery;
    private long telemetryFailures;
    private int lastTraffic, lastSubmissions;
    private bool initialized;
    private volatile bool writable;
    private volatile bool storageOk = true;
    private readonly int period = Math.Clamp(settings.GetValue("Monitoring:PeriodSeconds", 5), 1, 60);

    public void Pulse(string worker) => beats[worker] = Stopwatch.GetTimestamp();

    public void Request(string key, double ms, int code)
    {
        lock (gate)
        {
            total++;
            if (key is "POST /receipts.ms" or "POST /receipts/manual.ms") submissions++;
            if (code >= 500) errors++;
            Point(key, ms);
        }
    }

    private void Point(string key, double value, int volume = 1)
    {
        lock (gate)
        {
            if (!charts.TryGetValue(key, out var chart))
                charts[key] = chart = new Chart(key.EndsWith(".ms", StringComparison.Ordinal), key == "http.5xx");
            // Do not learn an inactive game as the standard workload.
            if (chart.Reference is null && value == 0 && key is "http.requests" or "intake.submissions") return;
            var point = chart.Observe(value, volume);
            if (point?.Signal is not { } signal) return;
            var now = DateTimeOffset.UtcNow;
            if (!warnings.TryGetValue(key, out var until) || until < now)
                logger.LogWarning("Statistical deviation in {Metric}: {Signal}, sample {Value}", key, signal, point.Value);
            warnings[key] = now.AddSeconds(60);
        }
    }

    public Status Current()
    {
        var stamp = Interlocked.Read(ref checkedAt);
        if (!writable || stamp == 0 || Stopwatch.GetElapsedTime(stamp).TotalSeconds > period * 3)
            return new(false, "Unhealthy", "database-or-startup");
        if (beats.Any(p => Stopwatch.GetElapsedTime(p.Value).TotalSeconds > 120))
            return new(false, "Unhealthy", "worker-stalled");
        if (!storageOk) return new(config.Workflows, config.Workflows ? "Degraded" : "Unhealthy", "object-storage");
        lock (gate)
        {
            if (warnings.Values.Any(end => end > DateTimeOffset.UtcNow))
                return new(true, "Degraded", "statistical-signal");
            return charts.Values.Any(c => c.Reference != null)
                ? new(true, "Healthy", "ok") : new(true, "WarmingUp", "baseline");
        }
    }

    public object Report()
    {
        lock (gate) return new
        {
            config.Service, config.Profile, status = Current(), probesFailed,
            windowSeconds = period, requests = lastTraffic, intakeSubmissions = lastSubmissions,
            telemetryFailures = Interlocked.Read(ref telemetryFailures),
            storageFailures = Interlocked.Read(ref storageFailure),
            workers = beats.ToDictionary(p => p.Key, p => Stopwatch.GetElapsedTime(p.Value).TotalSeconds),
            metrics = charts.OrderBy(p => p.Key).Select(p => new
            {
                name = p.Key, samples = p.Value.Samples, last = p.Value.Last,
                warning = warnings.GetValueOrDefault(p.Key) > DateTimeOffset.UtcNow
            }).ToArray()
        };
    }

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        using var listener = new ActivityListener
        {
            ShouldListenTo = source => source.Name == "Olympiad.Operations",
            Sample = (ref ActivityCreationOptions<ActivityContext> _) => ActivitySamplingResult.PropagationData,
            ActivityStopped = activity => Point(activity.OperationName + ".ms", activity.Duration.TotalMilliseconds)
        };
        ActivitySource.AddActivityListener(listener);
        using var timer = new PeriodicTimer(TimeSpan.FromSeconds(period));
        do
        {
            try
            {
                using var timeout = CancellationTokenSource.CreateLinkedTokenSource(stoppingToken);
                timeout.CancelAfter(TimeSpan.FromSeconds(2));
                await Probe(timeout.Token);
                if (probesFailed == 0 || ++recovery >= 2) writable = true;
                Interlocked.Exchange(ref checkedAt, Stopwatch.GetTimestamp());
            }
            catch (Exception e) when (!stoppingToken.IsCancellationRequested)
            {
                writable = false;
                recovery = 0;
                if (probesFailed++ == 0) logger.LogWarning("Database probe failed: {Kind}", e.GetType().Name);
            }
            lock (gate)
            {
                lastTraffic = total;
                lastSubmissions = submissions;
                Point("http.requests", total);
                if (config.Service == "intake") Point("intake.submissions", submissions);
                if (total > 0) Point("http.5xx", errors, total);
                submissions = errors = total = 0;
            }
            if (config.CheckStorage is not null)
            {
                using var timeout = CancellationTokenSource.CreateLinkedTokenSource(stoppingToken);
                timeout.CancelAfter(TimeSpan.FromSeconds(2));
                try { await config.CheckStorage(services, timeout.Token); storageOk = true; }
                catch (Exception) when (!stoppingToken.IsCancellationRequested)
                { storageOk = false; Interlocked.Increment(ref storageFailure); }
            }
        } while (await timer.WaitForNextTickAsync(stoppingToken));
    }

    private async Task Probe(CancellationToken ct)
    {
        var start = Stopwatch.GetTimestamp();
        await using var db = new NpgsqlConnection(settings["Storage:ConnectionString"]);
        await db.OpenAsync(ct);
        await using var cmd = db.CreateCommand();
        // Identifiers come only from the fixed service map below.
        cmd.CommandText = $"""
            SELECT NOT pg_is_in_recovery() AND current_setting('transaction_read_only') = 'off'
              AND has_table_privilege('{config.MainTable}', 'INSERT')
              AND has_table_privilege('{config.MainTable}', 'UPDATE')
              AND has_table_privilege('outbox', 'INSERT')
              {(config.Workflows ? "AND has_table_privilege('processes','INSERT')" : "")}
            """;
        if (await cmd.ExecuteScalarAsync(ct) is not true) throw new InvalidOperationException("Storage is read only");
        Point("db.probe.ms", Stopwatch.GetElapsedTime(start).TotalMilliseconds);
        try { await Collect(cmd, ct); }
        catch (Exception e) when (e is NpgsqlException or JsonException or OperationCanceledException or TimeoutException)
        {
            if (Interlocked.Increment(ref telemetryFailures) == 1)
                logger.LogWarning("Monitoring sample unavailable: {Kind}", e.GetType().Name);
        }
    }

    private async Task Collect(NpgsqlCommand cmd, CancellationToken ct)
    {
        cmd.CommandText = $"SELECT count(*) FROM (SELECT 1 FROM outbox WHERE {config.Pending}=0 LIMIT 10001) t";
        Point("outbox.pending", (long)(await cmd.ExecuteScalarAsync(ct))!);
        cmd.Parameters.AddWithValue("profile", config.Service + "/" + config.Profile + "/" + period);
        if (!initialized)
        {
            cmd.CommandText = "SELECT metric, baseline FROM monitoring_baselines WHERE profile=@profile";
            await using var reader = await cmd.ExecuteReaderAsync(ct);
            while (await reader.ReadAsync(ct))
            {
                var key = reader.GetString(0);
                var baseline = JsonSerializer.Deserialize<Baseline>(reader.GetString(1));
                if (baseline is null || baseline.Samples < Shewhart.Minimum || baseline.Sigma < 0 ||
                    baseline.Center < 0 || (key == "http.5xx" && baseline.Center > 1)) continue;
                lock (gate)
                {
                    if (!charts.ContainsKey(key)) charts[key] = new(key.EndsWith(".ms", StringComparison.Ordinal), key == "http.5xx");
                    charts[key].Restore(baseline);
                    persisted.Add(key);
                }
            }
            initialized = true;
        }
        KeyValuePair<string,Chart>[] trained;
        lock (gate) trained = charts.Where(p => p.Value.Reference != null && !persisted.Contains(p.Key)).ToArray();
        foreach (var (name, chart) in trained)
        {
            cmd.Parameters.Clear();
            cmd.Parameters.AddWithValue("profile", config.Service + "/" + config.Profile + "/" + period);
            cmd.Parameters.AddWithValue("metric", name);
            cmd.Parameters.AddWithValue("baseline", JsonSerializer.Serialize(chart.Reference));
            cmd.CommandText = """
                INSERT INTO monitoring_baselines(profile,metric,baseline) VALUES(@profile,@metric,@baseline)
                ON CONFLICT DO NOTHING
                """;
            await cmd.ExecuteNonQueryAsync(ct);
            persisted.Add(name);
        }
    }
}

public static class MonitoringSetup
{
    public static void AddMonitoring(this WebApplicationBuilder builder, string service,
        bool workflows = false, Func<IServiceProvider,CancellationToken,Task>? storage = null)
    {
        var table = service switch
        {
            "review" => "checks", "intake" => "receipts", "materials" => "print_jobs",
            _ => throw new ArgumentOutOfRangeException(nameof(service))
        };
        builder.Services.AddSingleton(new ProbeConfig(service, builder.Configuration["Monitoring:Profile"] ?? "default",
            table, service == "review" ? "published" : "delivered", workflows, storage));
        builder.Services.AddSingleton<RuntimeMonitor>();
        builder.Services.AddSingleton<Action<string>>(sp => sp.GetRequiredService<RuntimeMonitor>().Pulse);
        builder.Services.AddHostedService(sp => sp.GetRequiredService<RuntimeMonitor>());
    }

    public static void UseMonitoring(this WebApplication app)
    {
        var runtime = app.Services.GetRequiredService<RuntimeMonitor>();
        app.MapGet("/health/live", () => Results.Ok(new { alive = true }));
        app.MapGet("/health/ready", (HttpContext context) =>
        {
            context.Response.Headers.CacheControl = "no-store";
            var status = runtime.Current();
            return Results.Json(new { status.Ready, status.State }, statusCode: status.Ready ? 200 : 503);
        });
        app.Use(async (context, next) =>
        {
            var route = (context.GetEndpoint() as RouteEndpoint)?.RoutePattern.RawText;
            if (route is null || route.StartsWith("/health", StringComparison.Ordinal)
                || route == "/monitoring") { await next(); return; }
            var start = Stopwatch.GetTimestamp();
            var fault = false;
            try { await next(); }
            catch { fault = true; throw; }
            finally
            {
                runtime.Request(context.Request.Method + " " + route + ".ms",
                    Stopwatch.GetElapsedTime(start).TotalMilliseconds, fault ? 500 : context.Response.StatusCode);
            }
        });
    }
}
