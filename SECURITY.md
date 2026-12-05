# Security

Do not open public issues for suspected vulnerabilities, exposed credentials, or leaked location/checkpoint data. Use GitHub private vulnerability reporting once the repository is publicly hosted with that feature enabled, or contact the repository maintainer privately (the reporting channel will be confirmed before public hosting is enabled).

Operators supply their own Bright Data credentials via environment variables (`BRIGHT_DATA_API_KEY`). Never include keys in commands, issues, logs, fixtures, manifests, checkpoints, or exports, and rotate a credential immediately if exposure is suspected. Protect local SQLite checkpoint files and Nominatim location cache directories as potentially sensitive operator data, and note that cancelling or stopping a local process does not cancel an already-submitted remote provider job.
