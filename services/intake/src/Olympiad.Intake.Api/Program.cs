using Olympiad.Monitoring;
using Olympiad.Http;
using Olympiad.Intake.Api;
using Olympiad.Intake.Infrastructure.Persistence;
using Olympiad.Workflows.Infrastructure;
using Olympiad.Workflows.Application;

var builder = WebApplication.CreateBuilder(args);
var storage=builder.AddIntake();
builder.AddIntakeWorkflows(storage.Database,storage.Objects);
builder.AddMonitoring("intake", builder.Configuration.GetValue("Workflows:Enabled", true), storage: (sp, ct) => sp.GetService<Olympiad.Storage.S3.S3Objects>()?.ProbeAsync(ct) ?? Task.CompletedTask);
var app = builder.Build();
await app.Services.GetRequiredService<PostgresDatabase>().InitializeAsync();
if (app.Services.GetService<Olympiad.Storage.S3.S3Objects>() is { } objects) await objects.InitializeAsync(default);
app.UseRouting();
app.UseMonitoring();
app.UsePrivateResponses();
app.UseMiddleware<ErrorMiddleware>();
app.UseMiddleware<AuthorizationMiddleware>();
if(app.Services.GetService<IProcessStore>() is not null) await app.UseWorkflowsAsync();
app.MapIntake();
app.MapGet("/monitoring", (RuntimeMonitor monitor) => Results.Json(monitor.Report())).WithMetadata(new RequiredRoles("admin"));
app.MapGet("/monitoring/images", (HttpContext context) => Results.Json(
    context.RequestServices.GetService<Olympiad.Intake.Infrastructure.Images.CachedImageReader>()?.Report()
        ?? new { enabled = false })).WithMetadata(new RequiredRoles("admin"));
await app.RunAsync();

// Exposes the entry point to in-process HTTP integration tests without changing runtime behavior.
public partial class Program { }
