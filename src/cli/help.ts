export function showHelp(): void {
    console.log(`
Usage: ruckus [command] [options]

Commands:
  info                          Show system and project information
  config                        Show system and project configuration
  create feature <name>         Generate a new feature structure
  sonarqube init                Configure a SonarQube Server project
  sonarqube scan                Scan the current project
Options:
  -h, --help    Show this help message
  -v, --version Show CLI version
`);
}
