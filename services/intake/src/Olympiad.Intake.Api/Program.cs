using Olympiad.Monitoring;
using Olympiad.Intake.Api;
using Olympiad.Intake.Infrastructure.Persistence;

var builder = WebApplication.CreateBuilder(args);
builder.AddIntake();
builder.AddMonitoring("intake");
var app = builder.Build();
await app.Services.GetRequiredService<PostgresDatabase>().InitializeAsync();
app.UseRouting();
app.UseMonitoring();
app.UseMiddleware<ErrorMiddleware>();
app.UseMiddleware<AuthorizationMiddleware>();
app.MapIntake();
app.MapGet("/monitoring", (RuntimeMonitor monitor) => Results.Json(monitor.Report())).WithMetadata(new RequiredRoles("admin"));
await app.RunAsync();

// Exposes the entry point to in-process HTTP integration tests without changing runtime behavior.
public partial class Program { }
