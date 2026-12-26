using Olympiad.Monitoring;
using Olympiad.Intake.Api;
using Olympiad.Intake.Infrastructure.Persistence;

var builder = WebApplication.CreateBuilder(args);
builder.AddIntake();
builder.AddMonitoring("intake", storage: (sp, ct) => sp.GetService<Olympiad.Storage.S3.S3Objects>()?.ProbeAsync(ct) ?? Task.CompletedTask);
var app = builder.Build();
await app.Services.GetRequiredService<PostgresDatabase>().InitializeAsync();
if (app.Services.GetService<Olympiad.Storage.S3.S3Objects>() is { } objects) await objects.InitializeAsync(default);
app.UseRouting();
app.UseMonitoring();
app.UseMiddleware<ErrorMiddleware>();
app.UseMiddleware<AuthorizationMiddleware>();
app.MapIntake();
app.MapGet("/monitoring", (RuntimeMonitor monitor) => Results.Json(monitor.Report())).WithMetadata(new RequiredRoles("admin"));
app.MapGet("/monitoring/images", (HttpContext context) => Results.Json(
    context.RequestServices.GetService<Olympiad.Intake.Infrastructure.Images.CachedImageReader>()?.Report()
        ?? new { enabled = false })).WithMetadata(new RequiredRoles("admin"));
await app.RunAsync();

// Exposes the entry point to in-process HTTP integration tests without changing runtime behavior.
public partial class Program { }
