export function showHelp(): void {
    console.log(`
Usage: ruckus [command] [options]

Commands:
  info                          Show system and project information
  config                        Show system and project configuration
  create feature <name>         Generate a new feature structure
  create test <component>      Generate a test, then run it with the project's Vitest
                                [--mode basic|intermediate|advanced] [--type unit|integration]
                                [--output <path>] [--dry-run] [--force] [--no-run]
Options:
  -h, --help    Show this help message
  -v, --version Show CLI version
`);
}