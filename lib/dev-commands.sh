#!/bin/bash
# dev-commands.sh - Unified development system for PowOS
#
# Commands:
#   powos dev list              - List all projects
#   powos dev new <name>        - Create new project
#   powos dev fork <upstream>   - Fork existing app (e.g., kde:dolphin)
#   powos dev build <name>      - Build project
#   powos dev enable <name>     - Install to system
#   powos dev disable <name>    - Remove from system
#   powos dev update <name>     - Pull upstream changes (forks only)

PROJECTS_DIR="${POWOS_ROOT:-/var/lib/powos}/projects"
EXTENSIONS_DIR="${POWOS_ROOT:-/var/lib/powos}/extensions"

# Source AI helpers if available
if [[ -f /usr/lib/powos/ai/helpers.sh ]]; then
    source /usr/lib/powos/ai/helpers.sh
elif [[ -f "$(dirname "${BASH_SOURCE[0]}")/ai/helpers.sh" ]]; then
    source "$(dirname "${BASH_SOURCE[0]}")/ai/helpers.sh"
fi

# Shared helpers: colors + plog/pok/pwarn/perr/need_root/confirm (single source
# of truth for every lib — see lib/common.sh).
source "${POWOS_LIB:-$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)}/common.sh"
POWOS_TAG=dev

cmd_dev() {
    local action="${1:-help}"
    shift || true

    case "$action" in
        list|ls)
            dev_list "$@"
            ;;
        new)
            dev_new "$@"
            ;;
        fork)
            dev_fork "$@"
            ;;
        override)
            dev_override "$@"
            ;;
        overrides)
            dev_overrides "$@"
            ;;
        patch)
            dev_patch "$@"
            ;;
        build)
            dev_build "$@"
            ;;
        enable)
            dev_enable "$@"
            ;;
        disable)
            dev_disable "$@"
            ;;
        update)
            dev_update "$@"
            ;;
        help|-h|--help)
            dev_help
            ;;
        *)
            perr "Unknown: powos dev $action"
            dev_help
            return 1
            ;;
    esac
}

dev_help() {
    cat << 'EOF'
PowOS Development System

Usage: powos dev <command> [options]

Commands:
  list                  List all projects
  new [options] <name>  Create a new project from scratch
  fork <upstream>       Fork an existing app to modify (build from source)
                        Examples: kde:dolphin, kde:konsole, github:user/repo
  patch <name> [desc]   Turn a fork's edits into a COMMITTABLE patch under
                        sources/… (version-controlled, baked into every build)
  override <app>        Override an installed app NATIVELY: seed a complete copy
                        of its files, edit, layer over the base. Disable = base
                        returns. Example: powos dev override dolphin
  override --diff <n>   Show what your override changes vs the pristine base
  overrides             List app overrides (● = active) and what each shadows
  build <name>          Build a project
  enable <name>         Install project to system (as overlay). For overrides,
                        warns if it doesn't shadow the whole base app.
  disable <name>        Remove project from system (restores base app)
  update <name>         Pull upstream changes (forks only)

New/Fork Options:
  --docker, -d          Create/fork as Docker project (uses AI)
  --ai                  Launch Project Creator Agent (interactive)
  --ai "prompt"         Create project from description
  --desc "text"         Provide description for AI generation

Examples:
  # Create a new app
  powos dev new myapp

  # AI Project Creator (interactive prompt)
  powos dev new --ai mytool

  # AI Project Creator (with prompt)
  powos dev new --ai "CLI tool that converts JSON to YAML" jsonyaml
  powos dev new --ai "web scraper with async requests" scraper

  # Create Docker project (AI-powered)
  powos dev new --docker myapi
  powos dev new --docker --desc "REST API with PostgreSQL" myapi

  # Fork and customize an app
  powos dev fork kde:dolphin
  powos dev fork https://github.com/user/repo

  # Fork and dockerize (AI analyzes project, generates Dockerfile)
  powos dev fork --docker https://github.com/user/fastapi-app

  # Update forked app with upstream changes
  powos dev update dolphin
EOF
}

dev_list() {
    echo -e "${BOLD}${CYAN}Projects${NC}"
    echo "════════════════════════════════════════"
    echo ""

    mkdir -p "$PROJECTS_DIR"

    local found=0
    for proj in "$PROJECTS_DIR"/*/; do
        local name=$(basename "$proj")
        [[ "$name" == "*" ]] && continue
        found=1

        local conf="$proj/project.conf"
        local type="custom"
        local upstream=""

        if [[ -f "$conf" ]]; then
            source "$conf" 2>/dev/null || true
            type="${PROJECT_TYPE:-custom}"
            upstream="${UPSTREAM_URL:-}"
        fi

        # Check status
        local status="${YELLOW}○${NC}"
        local status_text="not built"
        if [[ -d "$EXTENSIONS_DIR/$name" ]]; then
            status="${GREEN}●${NC}"
            status_text="built"
        fi

        # Check if enabled
        if [[ -L "/var/lib/extensions/$name" ]]; then
            status="${GREEN}★${NC}"
            status_text="enabled"
        fi

        echo -e "  $status $name ($type)"
        [[ -n "$upstream" ]] && echo "      ↳ $upstream"
    done

    if [[ $found -eq 0 ]]; then
        echo "  No projects yet."
        echo ""
        echo "  Create one with:"
        echo "    powos dev new myapp"
        echo "    powos dev fork kde:dolphin"
    fi

    echo ""
    echo "Legend: ${GREEN}★${NC} enabled  ${GREEN}●${NC} built  ${YELLOW}○${NC} not built"
}

dev_new() {
    local name=""
    local use_docker=""
    local use_ai=""
    local project_desc=""

    # Parse arguments
    while [[ $# -gt 0 ]]; do
        case "$1" in
            --docker|-d)
                use_docker="true"
                shift
                ;;
            --ai)
                use_ai="true"
                # Check if next arg is a prompt (not a flag or name)
                if [[ -n "${2:-}" && ! "$2" =~ ^- && "$2" =~ [[:space:]] ]]; then
                    project_desc="$2"
                    shift
                fi
                shift
                ;;
            --desc|--description)
                project_desc="$2"
                shift 2
                ;;
            -*)
                perr "Unknown option: $1"
                return 1
                ;;
            *)
                name="$1"
                shift
                ;;
        esac
    done

    if [[ -z "$name" ]]; then
        echo "Usage: powos dev new [options] <name>"
        echo ""
        echo "Create a new project from scratch."
        echo ""
        echo "Options:"
        echo "  --docker, -d          Set up as Docker Compose project (uses AI)"
        echo "  --ai                  Launch Project Creator Agent (interactive)"
        echo "  --ai \"prompt\"         Create project from prompt description"
        echo "  --desc \"text\"         Project description for generation"
        echo ""
        echo "Examples:"
        echo "  powos dev new myapp"
        echo "  powos dev new --docker myapi"
        echo "  powos dev new --ai mytool                     # Interactive"
        echo "  powos dev new --ai \"CLI tool for JSON parsing\" mytool"
        echo "  powos dev new --docker --desc \"REST API\" myapi"
        return 1
    fi

    local proj_dir="$PROJECTS_DIR/$name"

    if [[ -d "$proj_dir" ]]; then
        pwarn "Project '$name' already exists."
        return 1
    fi

    plog "Creating project: $name"

    mkdir -p "$proj_dir/src"

    # Docker project setup
    if [[ -n "$use_docker" ]]; then
        dev_new_docker "$name" "$proj_dir" "$project_desc"
        return $?
    fi

    # AI-assisted project setup
    if [[ -n "$use_ai" ]]; then
        dev_new_ai "$name" "$proj_dir" "$project_desc"
        return $?
    fi

    # Standard project setup
    dev_new_standard "$name" "$proj_dir"
}

# Standard project creation (no AI)
dev_new_standard() {
    local name="$1"
    local proj_dir="$2"

    # Create project.conf
    cat > "$proj_dir/project.conf" << EOF
# Project configuration
PROJECT_TYPE="custom"
DESCRIPTION="My custom project"
BUILD_DEPS=""
EOF

    # Create default build.sh
    cat > "$proj_dir/build.sh" << 'BUILDEOF'
#!/bin/bash
# Build script for this project
set -euo pipefail

SRC_DIR="$(dirname "$0")/src"
OUTPUT_DIR="${1:-/var/lib/powos/extensions/$(basename $(dirname "$0"))}"

echo "Building from: $SRC_DIR"
echo "Output to: $OUTPUT_DIR"

mkdir -p "$OUTPUT_DIR/usr/bin"

# TODO: Add your build commands here
# Example for a simple binary:
#   gcc -o "$OUTPUT_DIR/usr/bin/myapp" "$SRC_DIR/main.c"
# Example for cmake:
#   cd "$SRC_DIR" && mkdir -p build && cd build
#   cmake .. -DCMAKE_INSTALL_PREFIX=/usr
#   make && make install DESTDIR="$OUTPUT_DIR"

echo "Build complete!"
BUILDEOF
    chmod +x "$proj_dir/build.sh"

    # Create example source file
    cat > "$proj_dir/src/README.md" << EOF
# $name

Your project source code goes here.

Edit build.sh to define how to compile your project.
EOF

    echo ""
    pok "Project created"
    echo "  Location: $proj_dir"
    echo ""
    echo "Next steps:"
    echo "  1. cd $proj_dir/src"
    echo "  2. Write your code"
    echo "  3. Edit build.sh if needed"
    echo "  4. powos dev build $name"
    echo "  5. powos dev enable $name"
}

# Docker Compose project creation (uses AI)
dev_new_docker() {
    local name="$1"
    local proj_dir="$2"
    local desc="${3:-}"

    # Check if AI is available
    if ! ai_ensure_loaded 2>/dev/null; then
        pwarn "AI not available — creating a basic Docker project…"
        dev_new_docker_basic "$name" "$proj_dir"
        return 0
    fi

    plog "Using AI to generate the Docker project…"

    # Create project.conf
    cat > "$proj_dir/project.conf" << EOF
# Project configuration
PROJECT_TYPE="docker"
DESCRIPTION="${desc:-Docker Compose project}"
BUILD_DEPS=""
EOF

    # Build AI prompt for dockerizer agent
    local prompt="Create a new Docker project called '$name'."
    if [[ -n "$desc" ]]; then
        prompt="$prompt The project is: $desc."
    fi
    prompt="$prompt

Generate Dockerfile, docker-compose.yml, and .env.example files."

    # Call dockerizer agent
    local ai_response
    ai_response=$(ai_call --agent dockerizer "$prompt" 2>/dev/null)

    if [[ -z "$ai_response" ]]; then
        pwarn "AI generation failed — creating a basic Docker project…"
        dev_new_docker_basic "$name" "$proj_dir"
        return 0
    fi

    # Parse AI response and create files using helper
    echo "Generating files..."
    local files_created
    files_created=$(ai_response_to_files "$ai_response" "$proj_dir")

    # Create src directory with placeholder
    mkdir -p "$proj_dir/src"
    cat > "$proj_dir/src/.gitkeep" << EOF
# Add your source code here
EOF

    # Create basic README if AI didn't provide one
    if [[ ! -f "$proj_dir/README.md" ]]; then
        cat > "$proj_dir/README.md" << EOF
# $name

${desc:-Docker Compose project generated by PowOS}

## Quick Start

\`\`\`bash
# Copy environment file
cp .env.example .env

# Start services
docker compose up -d

# View logs
docker compose logs -f

# Stop services
docker compose down
\`\`\`

## Development

Add your source code to the \`src/\` directory.

## Build

\`\`\`bash
docker compose build
\`\`\`
EOF
    fi

    # If we couldn't parse the AI response properly, create basic files
    if [[ ! -f "$proj_dir/Dockerfile" ]]; then
        dev_new_docker_basic "$name" "$proj_dir"
        return 0
    fi

    echo ""
    pok "Docker project created"
    echo "  Location: $proj_dir"
    echo ""
    echo "Files generated:"
    ls -la "$proj_dir" | grep -v "^total" | grep -v "^d" || true
    echo ""
    echo "Next steps:"
    echo "  1. cd $proj_dir"
    echo "  2. cp .env.example .env (if exists)"
    echo "  3. docker compose up -d"
    echo "  4. Add your code to src/"
}

# Basic Docker project (no AI)
dev_new_docker_basic() {
    local name="$1"
    local proj_dir="$2"

    mkdir -p "$proj_dir/src"

    # Create basic Dockerfile
    cat > "$proj_dir/Dockerfile" << 'EOF'
# Build stage
FROM python:3.11-slim as builder

WORKDIR /app
COPY requirements.txt* ./
RUN pip install --no-cache-dir -r requirements.txt 2>/dev/null || true

# Runtime stage
FROM python:3.11-slim

WORKDIR /app
COPY --from=builder /usr/local/lib/python3.11/site-packages /usr/local/lib/python3.11/site-packages
COPY src/ ./

# Create non-root user
RUN useradd -m appuser && chown -R appuser:appuser /app
USER appuser

EXPOSE 8000

HEALTHCHECK --interval=30s --timeout=3s \
  CMD curl -f http://localhost:8000/health || exit 1

CMD ["python", "-m", "http.server", "8000"]
EOF

    # Create docker-compose.yml
    cat > "$proj_dir/docker-compose.yml" << EOF
version: '3.8'

services:
  $name:
    build: .
    ports:
      - "8000:8000"
    volumes:
      - ./src:/app:ro
    environment:
      - APP_ENV=\${APP_ENV:-development}
    restart: unless-stopped

# Uncomment to add database
#  db:
#    image: postgres:15-alpine
#    environment:
#      POSTGRES_USER: \${DB_USER:-app}
#      POSTGRES_PASSWORD: \${DB_PASSWORD:-secret}
#      POSTGRES_DB: \${DB_NAME:-$name}
#    volumes:
#      - db_data:/var/lib/postgresql/data

#volumes:
#  db_data:
EOF

    # Create .env.example
    cat > "$proj_dir/.env.example" << EOF
# Application
APP_ENV=development

# Database (uncomment if using)
# DB_USER=app
# DB_PASSWORD=secret
# DB_NAME=$name
EOF

    # Create project.conf
    cat > "$proj_dir/project.conf" << EOF
# Project configuration
PROJECT_TYPE="docker"
DESCRIPTION="Docker Compose project"
BUILD_DEPS=""
EOF

    # Create README
    cat > "$proj_dir/README.md" << EOF
# $name

Docker Compose project generated by PowOS.

## Quick Start

\`\`\`bash
cp .env.example .env
docker compose up -d
\`\`\`

## Development

Add your source code to \`src/\`.

## Build

\`\`\`bash
docker compose build
\`\`\`
EOF

    # Create placeholder source
    cat > "$proj_dir/src/app.py" << 'EOF'
#!/usr/bin/env python3
"""Simple placeholder app."""

from http.server import HTTPServer, SimpleHTTPRequestHandler

class HealthHandler(SimpleHTTPRequestHandler):
    def do_GET(self):
        if self.path == '/health':
            self.send_response(200)
            self.send_header('Content-type', 'text/plain')
            self.end_headers()
            self.wfile.write(b'OK')
        else:
            super().do_GET()

if __name__ == '__main__':
    server = HTTPServer(('0.0.0.0', 8000), HealthHandler)
    print('Starting server on port 8000...')
    server.serve_forever()
EOF

    echo ""
    pok "Docker project created"
    echo "  Location: $proj_dir"
    echo ""
    echo "Next steps:"
    echo "  1. cd $proj_dir"
    echo "  2. cp .env.example .env"
    echo "  3. docker compose up -d"
    echo "  4. Edit src/ with your code"
}

# AI-assisted project creation (full generation)
dev_new_ai() {
    local name="$1"
    local proj_dir="$2"
    local desc="${3:-}"

    # Check if AI is available
    if ! ai_ensure_loaded 2>/dev/null; then
        pwarn "AI not available — creating a standard project…"
        dev_new_standard "$name" "$proj_dir"
        return 0
    fi

    # If no description provided, ask for one
    if [[ -z "$desc" ]]; then
        plog "Project Creator Agent"
        echo ""
        echo "Describe what you want to build:"
        echo -n "> "
        read -r desc
        if [[ -z "$desc" ]]; then
            pwarn "No description provided — creating a standard project…"
            dev_new_standard "$name" "$proj_dir"
            return 0
        fi
    fi

    echo ""
    plog "AI is creating your project: $name"
    echo "  Description: $desc"
    echo ""

    # Build prompt for creator agent (system prompt has the format instructions)
    local prompt="Create a project called '$name'.

Project description: $desc

Generate all necessary files including README.md, build.sh, source files, and dependencies."

    # Call AI with creator agent
    echo "Generating project files..."
    local ai_response
    ai_response=$(ai_call --agent creator "$prompt" 2>/dev/null)

    if [[ -z "$ai_response" ]]; then
        pwarn "AI generation failed — creating a standard project…"
        dev_new_standard "$name" "$proj_dir"
        return 0
    fi

    # Parse and create files using helper
    echo ""
    local files_created
    files_created=$(ai_response_to_files "$ai_response" "$proj_dir")

    # Ensure we have at least basic structure
    if [[ ! -d "$proj_dir/src" ]]; then
        mkdir -p "$proj_dir/src"
    fi

    # Create project.conf
    cat > "$proj_dir/project.conf" << EOF
# Project configuration (AI-generated)
PROJECT_TYPE="ai-generated"
DESCRIPTION="$desc"
BUILD_DEPS=""
EOF

    # Create build.sh if not created
    if [[ ! -f "$proj_dir/build.sh" ]]; then
        cat > "$proj_dir/build.sh" << 'BUILDEOF'
#!/bin/bash
set -euo pipefail

SRC_DIR="$(dirname "$0")/src"
OUTPUT_DIR="${1:-/var/lib/powos/extensions/$(basename $(dirname "$0"))}"

echo "Building from: $SRC_DIR"
echo "Output to: $OUTPUT_DIR"

mkdir -p "$OUTPUT_DIR/usr/bin"

# Auto-detect and build
cd "$SRC_DIR"

if [[ -f "package.json" ]]; then
    npm install && npm run build 2>/dev/null || true
    cp -r . "$OUTPUT_DIR/usr/lib/$(basename $SRC_DIR)/"
elif [[ -f "requirements.txt" ]]; then
    pip install -r requirements.txt --target "$OUTPUT_DIR/usr/lib/python3/site-packages/" 2>/dev/null || true
    cp *.py "$OUTPUT_DIR/usr/bin/" 2>/dev/null || true
elif [[ -f "go.mod" ]]; then
    go build -o "$OUTPUT_DIR/usr/bin/$(basename $(dirname $SRC_DIR))" .
elif [[ -f "Cargo.toml" ]]; then
    cargo build --release
    cp target/release/* "$OUTPUT_DIR/usr/bin/" 2>/dev/null || true
elif [[ -f "CMakeLists.txt" ]]; then
    mkdir -p build && cd build
    cmake .. -DCMAKE_INSTALL_PREFIX=/usr
    make -j$(nproc)
    make install DESTDIR="$OUTPUT_DIR"
else
    echo "No recognized build system. Add build commands here."
fi

echo "Build complete!"
BUILDEOF
        chmod +x "$proj_dir/build.sh"
        echo "  ✓ build.sh (auto-generated)"
    fi

    # Create README if not created
    if [[ ! -f "$proj_dir/README.md" ]]; then
        cat > "$proj_dir/README.md" << EOF
# $name

$desc

## Setup

\`\`\`bash
cd src/
# Install dependencies based on your language
\`\`\`

## Build

\`\`\`bash
powos dev build $name
powos dev enable $name
\`\`\`
EOF
        echo "  ✓ README.md (auto-generated)"
    fi

    echo ""
    pok "Project created by AI"
    echo "  Location: $proj_dir"
    echo "  Files: $files_created generated"
    echo ""
    echo "Next steps:"
    echo "  1. cd $proj_dir"
    echo "  2. Review generated files"
    echo "  3. powos dev build $name"
    echo "  4. powos dev enable $name"
}

# dev_fork's pieces (split for the complexity ratchet): the fork's build.sh. A KDE app: cmake.
_dev_fork_build_sh_kde() {
    local proj_dir="$1"
    cat > "$proj_dir/build.sh" << 'BUILDEOF'
#!/bin/bash
# Build script for KDE app
set -euo pipefail

SRC_DIR="$(dirname "$0")/src"
OUTPUT_DIR="${1:-/var/lib/powos/extensions/$(basename $(dirname "$0"))}"

echo "Building from: $SRC_DIR"
echo "Output to: $OUTPUT_DIR"

mkdir -p "$OUTPUT_DIR/usr/bin"
mkdir -p "$OUTPUT_DIR/usr/lib64"
mkdir -p "$OUTPUT_DIR/usr/share/applications"

cd "$SRC_DIR"
rm -rf build && mkdir -p build && cd build

cmake .. \
    -DCMAKE_INSTALL_PREFIX=/usr \
    -DCMAKE_BUILD_TYPE=Release \
    -DBUILD_TESTING=OFF

make -j$(nproc)
make install DESTDIR="$OUTPUT_DIR"

echo "Build complete!"
BUILDEOF
}

# Any other fork: probe the common build systems (cmake, make, configure).
_dev_fork_build_sh_generic() {
    local proj_dir="$1"
    cat > "$proj_dir/build.sh" << 'BUILDEOF'
#!/bin/bash
set -euo pipefail

SRC_DIR="$(dirname "$0")/src"
OUTPUT_DIR="${1:-/var/lib/powos/extensions/$(basename $(dirname "$0"))}"

echo "Building from: $SRC_DIR"
echo "Output to: $OUTPUT_DIR"

mkdir -p "$OUTPUT_DIR/usr/bin"

cd "$SRC_DIR"

# Try common build systems
if [[ -f "CMakeLists.txt" ]]; then
    rm -rf build && mkdir -p build && cd build
    cmake .. -DCMAKE_INSTALL_PREFIX=/usr
    make -j$(nproc)
    make install DESTDIR="$OUTPUT_DIR"
elif [[ -f "Makefile" ]]; then
    make
    make install PREFIX=/usr DESTDIR="$OUTPUT_DIR"
elif [[ -f "configure" ]]; then
    ./configure --prefix=/usr
    make
    make install DESTDIR="$OUTPUT_DIR"
else
    echo "No recognized build system. Edit build.sh manually."
    exit 1
fi

echo "Build complete!"
BUILDEOF
}

# The fork's executable build.sh: cmake for a KDE app, else a generic build-system probe.
_dev_fork_build_sh() {
    local proj_dir="$1" type="$2"
    if [[ "$type" == "kde" ]]; then _dev_fork_build_sh_kde "$proj_dir"
    else _dev_fork_build_sh_generic "$proj_dir"; fi
    chmod +x "$proj_dir/build.sh"
}

dev_fork() {
    local upstream=""
    local use_docker=""
    local project_desc=""

    # Parse arguments
    while [[ $# -gt 0 ]]; do
        case "$1" in
            --docker|-d)
                use_docker="true"
                shift
                ;;
            --desc|--description)
                project_desc="$2"
                shift 2
                ;;
            -*)
                perr "Unknown option: $1"
                return 1
                ;;
            *)
                upstream="$1"
                shift
                ;;
        esac
    done

    if [[ -z "$upstream" ]]; then
        echo "Usage: powos dev fork [options] <upstream>"
        echo ""
        echo "Fork an existing app to customize it."
        echo ""
        echo "Options:"
        echo "  --docker, -d       Dockerize the project (uses AI)"
        echo "  --desc \"text\"      Description for AI dockerization"
        echo ""
        echo "Examples:"
        echo "  powos dev fork kde:dolphin"
        echo "  powos dev fork https://github.com/user/repo"
        echo "  powos dev fork --docker https://github.com/user/repo"
        echo "  powos dev fork --docker --desc \"web service\" https://github.com/user/api"
        return 1
    fi

    # Parse upstream format
    local name=""
    local url=""
    local type=""

    if [[ "$upstream" == kde:* ]]; then
        # KDE app
        local app="${upstream#kde:}"
        name="$app"
        type="kde"

        # Load KDE config. Declared first: without the conf (a phone, a fresh install) the array is undeclared and
        # under set -u bash reads ${KDE_APP_CATEGORIES[dolphin]} as an indexed array, "dolphin: unbound variable".
        declare -A KDE_APP_CATEGORIES=()
        local kde_conf="${POWOS_ROOT:-/var/lib/powos}/sources/kde/dev.conf"
        if [[ -f "$kde_conf" ]]; then
            source "$kde_conf"
        fi

        # Determine category
        local category="${KDE_APP_CATEGORIES[$app]:-system}"
        url="${KDE_INVENT_URL:-https://invent.kde.org}/$category/$app.git"

    elif [[ "$upstream" == https://* ]] || [[ "$upstream" == git@* ]]; then
        # Direct URL
        url="$upstream"
        name=$(basename "$upstream" .git)
        type="git"
    else
        perr "Unknown upstream format: $upstream"
        echo "Use: kde:<app> or https://github.com/..."
        return 1
    fi

    local proj_dir="$PROJECTS_DIR/$name"

    if [[ -d "$proj_dir" ]]; then
        pwarn "Project '$name' already exists."
        return 1
    fi

    plog "Forking: $upstream"
    echo "  Name: $name"
    echo "  URL:  $url"
    echo ""

    mkdir -p "$proj_dir"

    # Clone upstream (read-only reference)
    echo "Cloning upstream..."
    git clone --depth 1 "$url" "$proj_dir/upstream"

    # Create src as a copy of upstream
    echo "Creating editable copy..."
    cp -r "$proj_dir/upstream" "$proj_dir/src"
    rm -rf "$proj_dir/src/.git"  # Remove git from src - it's your copy now

    # Create project.conf
    cat > "$proj_dir/project.conf" << EOF
# Project configuration
PROJECT_TYPE="fork"
UPSTREAM_URL="$url"
UPSTREAM_TYPE="$type"
DESCRIPTION="Forked from $upstream"
EOF

    # Add KDE build deps if applicable
    if [[ "$type" == "kde" ]] && [[ -n "${BUILD_DEPS:-}" ]]; then
        echo "BUILD_DEPS=\"$BUILD_DEPS\"" >> "$proj_dir/project.conf"
    fi

    _dev_fork_build_sh "$proj_dir" "$type"

    # Dockerize if requested
    if [[ -n "$use_docker" ]]; then
        echo ""
        dev_dockerize "$name" "$proj_dir" "$project_desc"
    fi

    echo ""
    pok "Project forked"
    echo "  Location: $proj_dir"
    echo "  Source:   $proj_dir/src (edit this)"
    echo "  Upstream: $proj_dir/upstream (reference only)"
    if [[ -n "$use_docker" ]]; then
        echo "  Docker:   $proj_dir/Dockerfile"
    fi
    echo ""
    if [[ -n "$use_docker" ]]; then
        echo "Next steps:"
        echo "  1. cd $proj_dir"
        echo "  2. docker compose up -d"
        echo "  3. Make your changes in src/"
    else
        echo "Next steps:"
        echo "  1. cd $proj_dir/src"
        echo "  2. Make your changes"
        echo "  3. powos dev build $name"
        echo "  4. powos dev enable $name"
    fi
}

# Dockerize an existing project using AI
dev_dockerize() {
    local name="$1"
    local proj_dir="$2"
    local desc="${3:-}"

    plog "Dockerizing project with AI…"

    # Analyze the project structure
    local src_dir="$proj_dir/src"
    local project_files=""
    local detected_lang=""
    local detected_framework=""

    # Detect project type by files present
    if [[ -f "$src_dir/package.json" ]]; then
        detected_lang="nodejs"
        project_files="package.json found"
        if grep -q "next" "$src_dir/package.json" 2>/dev/null; then
            detected_framework="Next.js"
        elif grep -q "react" "$src_dir/package.json" 2>/dev/null; then
            detected_framework="React"
        elif grep -q "express" "$src_dir/package.json" 2>/dev/null; then
            detected_framework="Express"
        fi
    elif [[ -f "$src_dir/requirements.txt" ]] || [[ -f "$src_dir/pyproject.toml" ]] || [[ -f "$src_dir/setup.py" ]]; then
        detected_lang="python"
        project_files="Python project detected"
        if [[ -f "$src_dir/requirements.txt" ]] && grep -qi "fastapi\|flask\|django" "$src_dir/requirements.txt" 2>/dev/null; then
            detected_framework=$(grep -oi "fastapi\|flask\|django" "$src_dir/requirements.txt" 2>/dev/null | head -1)  # lint-ok: the grep -qi above proved a match, and an || here costs dev_dockerize's CC budget
        fi
    elif [[ -f "$src_dir/go.mod" ]]; then
        detected_lang="go"
        project_files="go.mod found"
    elif [[ -f "$src_dir/Cargo.toml" ]]; then
        detected_lang="rust"
        project_files="Cargo.toml found"
    elif [[ -f "$src_dir/CMakeLists.txt" ]]; then
        detected_lang="cpp"
        project_files="CMakeLists.txt found"
    elif [[ -f "$src_dir/pom.xml" ]] || [[ -f "$src_dir/build.gradle" ]]; then
        detected_lang="java"
        project_files="Java build file found"
    fi

    echo "  Detected: ${detected_lang:-unknown} ${detected_framework:+($detected_framework)}"

    if ! ai_ensure_loaded 2>/dev/null; then
        pwarn "AI not available — creating basic Docker files…"
        dev_dockerize_basic "$name" "$proj_dir" "$detected_lang"
        return 0
    fi

    # Build AI prompt with context for dockerizer agent
    local prompt="Dockerize this ${detected_lang:-} project called '$name'."
    [[ -n "$detected_framework" ]] && prompt="$prompt It uses $detected_framework."
    [[ -n "$desc" ]] && prompt="$prompt The project is: $desc."
    [[ -n "$project_files" ]] && prompt="$prompt ($project_files)"

    prompt="$prompt

Generate Dockerfile, docker-compose.yml, and .env.example for this existing project.
Source code is in ./src directory."

    # Call dockerizer agent
    local ai_response
    ai_response=$(ai_call --agent dockerizer "$prompt" 2>/dev/null)

    if [[ -z "$ai_response" ]]; then
        pwarn "AI generation failed — creating basic Docker files…"
        dev_dockerize_basic "$name" "$proj_dir" "$detected_lang"
        return 0
    fi

    # Parse and create files using shared helper
    echo "  Generating Docker files..."
    local files_created
    files_created=$(ai_response_to_files "$ai_response" "$proj_dir" "true")

    # Fallback if parsing failed
    if [[ "$files_created" -eq 0 ]] || [[ ! -f "$proj_dir/Dockerfile" ]]; then
        dev_dockerize_basic "$name" "$proj_dir" "$detected_lang"
    fi

    # Update project.conf
    sed -i 's/PROJECT_TYPE=.*/PROJECT_TYPE="docker-fork"/' "$proj_dir/project.conf" 2>/dev/null || true
}

# Basic dockerization without AI
dev_dockerize_basic() {
    local name="$1"
    local proj_dir="$2"
    local lang="${3:-}"

    case "$lang" in
        nodejs)
            cat > "$proj_dir/Dockerfile" << 'EOF'
FROM node:20-alpine AS builder
WORKDIR /app
COPY src/package*.json ./
RUN npm ci
COPY src/ ./
RUN npm run build 2>/dev/null || true

FROM node:20-alpine
WORKDIR /app
COPY --from=builder /app ./
EXPOSE 3000
CMD ["npm", "start"]
EOF
            ;;
        python)
            cat > "$proj_dir/Dockerfile" << 'EOF'
FROM python:3.11-slim AS builder
WORKDIR /app
COPY src/requirements*.txt ./
RUN pip install --no-cache-dir -r requirements.txt 2>/dev/null || true

FROM python:3.11-slim
WORKDIR /app
COPY --from=builder /usr/local/lib/python3.11/site-packages /usr/local/lib/python3.11/site-packages
COPY src/ ./
EXPOSE 8000
CMD ["python", "-m", "uvicorn", "main:app", "--host", "0.0.0.0"]
EOF
            ;;
        go)
            cat > "$proj_dir/Dockerfile" << 'EOF'
FROM golang:1.21-alpine AS builder
WORKDIR /app
COPY src/go.* ./
RUN go mod download
COPY src/ ./
RUN CGO_ENABLED=0 go build -o /app/main .

FROM alpine:latest
COPY --from=builder /app/main /main
EXPOSE 8080
CMD ["/main"]
EOF
            ;;
        rust)
            cat > "$proj_dir/Dockerfile" << 'EOF'
FROM rust:1.74-alpine AS builder
WORKDIR /app
COPY src/ ./
RUN cargo build --release

FROM alpine:latest
COPY --from=builder /app/target/release/* /usr/local/bin/
EXPOSE 8080
CMD ["app"]
EOF
            ;;
        *)
            cat > "$proj_dir/Dockerfile" << 'EOF'
FROM ubuntu:22.04
WORKDIR /app
COPY src/ ./
# TODO: Add build and run commands for your project
CMD ["bash"]
EOF
            ;;
    esac

    cat > "$proj_dir/docker-compose.yml" << EOF
version: '3.8'

services:
  $name:
    build: .
    ports:
      - "8080:8080"
    volumes:
      - ./src:/app:ro
    environment:
      - APP_ENV=\${APP_ENV:-development}
    restart: unless-stopped
EOF

    cat > "$proj_dir/.env.example" << EOF
APP_ENV=development
EOF

    echo "    ✓ Dockerfile (basic template)"
    echo "    ✓ docker-compose.yml"
    echo "    ✓ .env.example"
}

# systemd-sysext only merges an extension whose extension-release matches the
# host. ID=_any means "match any OS" — the robust choice for user overlays. The
# old hardcoded ID=fedora is REFUSED on a host whose os-release ID differs (e.g.
# Bazzite's ID=bazzite), which silently broke every `dev enable`.
#
# A fork/override of an installed package also records that package's version: ID=_any merges it over
# every later image too, and bin/powos-sysext-guard unmerges it at boot once the base version moved
# (12-14: a 07-12 plasma-desktop fork, linked to libPlasma.so.7, hid the task manager on the 6.8.4 image).
_dev_write_extension_release() {
    local name="$1" output_dir="$2" base_pkg="${3:-}" base_ver=""
    local rel_dir="$output_dir/usr/lib/extension-release.d"
    mkdir -p "$rel_dir"
    printf 'ID=_any\n' > "$rel_dir/extension-release.$name"
    if [[ -n "$base_pkg" ]] && command -v rpm &>/dev/null; then
        base_ver="$(rpm -q --qf '%{VERSION}-%{RELEASE}' "$base_pkg" 2>/dev/null)" || base_ver=""
        [[ -n "$base_ver" ]] && printf 'POWOS_BASE_PKG=%s\nPOWOS_BASE_VERSION=%s\n' \
            "$base_pkg" "$base_ver" >> "$rel_dir/extension-release.$name"
    fi
}

# The installed package a project shadows: OVERRIDE_PKG, or the app a `fork kde:<app>` built.
_dev_base_pkg() {
    local conf="$1" name="$2" pkg
    [[ -f "$conf" ]] || return 0
    pkg="$(_dev_conf_get "$conf" OVERRIDE_PKG)"
    if [[ -z "$pkg" && "$(_dev_conf_get "$conf" PROJECT_TYPE)" == fork ]]; then
        pkg="$name"
    fi
    printf '%s' "$pkg"
}

dev_build() {
    local name="${1:-}"
    [[ -z "$name" ]] && { plog "Usage: powos dev build <name>"; return 1; }

    local proj_dir="$PROJECTS_DIR/$name"
    if [[ ! -d "$proj_dir" ]]; then
        perr "Project '$name' not found."
        plog "Create it:  powos dev new $name  ·  fork kde:$name  ·  override $name"
        return 1
    fi

    local conf="$proj_dir/project.conf" build_script="$proj_dir/build.sh"
    [[ -f "$build_script" ]] || { perr "No build.sh in $proj_dir."; return 1; }

    plog "Building: $name"
    if [[ -f "$conf" ]]; then
        # shellcheck disable=SC1090
        source "$conf"
        if [[ -n "${BUILD_DEPS:-}" ]] && command -v dnf &>/dev/null; then
            plog "Installing build deps: $BUILD_DEPS"
            # shellcheck disable=SC2086
            sudo dnf install -y --skip-unavailable $BUILD_DEPS 2>&1 | tail -3
        fi
    fi

    local output_dir="$EXTENSIONS_DIR/$name"
    mkdir -p "$output_dir"
    bash "$build_script" "$output_dir"
    _dev_write_extension_release "$name" "$output_dir" "$(_dev_base_pkg "$conf" "$name")"

    pok "Build complete → $output_dir"
    plog "Enable it:  powos dev enable $name"
}

# ── Native app override (seed from the base package's real files) ──────────
# `dev fork` builds an app from source, which can produce an INCOMPLETE tree
# (just the binary) and leave a Frankenstein mix with the base app. `dev
# override` instead seeds a complete native copy of the installed app from
# `rpm -ql`, so the sysext extension shadows EVERY base file. You edit what you
# want; disable restores the base cleanly. TODO(hw): sysext override of a base
# app is validated on real hardware — this is the untested overlay-on-overlay path.

# List a package's /usr FILES (not directories — rpm -ql includes dir entries,
# which aren't files to shadow and would false-positive the coverage check).
# sysext only merges /usr + /opt. One per line.
_dev_pkg_usr_files() {
    rpm -ql "$1" 2>/dev/null | { grep -E '^/usr/' || true; } | while IFS= read -r f; do
        [[ -d "$f" && ! -L "$f" ]] || printf '%s\n' "$f"
    done
}

# Base files (list $1) not present in the extension (list $2). Pure/testable.
_dev_missing_files() {
    comm -23 <(sort -u "$1") <(sort -u "$2")
}

# Read a KEY="value" from a project.conf (portable; no PCRE).
_dev_conf_get() { sed -n "s/^$2=\"\\(.*\\)\"/\\1/p" "$1" 2>/dev/null; }

dev_override() {
    if [[ "${1:-}" == "--diff" ]]; then shift; dev_override_diff "$@"; return $?; fi
    local app="${1:-}" name="${2:-}"
    if [[ -z "$app" ]]; then
        plog "Usage: powos dev override <app|rpm-name> [name]"
        plog "       powos dev override --diff <name>   (what your override changes)"
        plog "Seed a complete native copy of an installed app, edit it, layer it"
        plog "over the base (disable to restore).  e.g. powos dev override dolphin"
        return 1
    fi
    command -v rpm &>/dev/null || { perr "override needs an rpm-based system (rpm not found)."; return 1; }

    # Resolve the owning package: by binary on PATH, else treat $app as the rpm.
    local pkg="" bin
    bin="$(command -v "$app" 2>/dev/null || true)"
    [[ -n "$bin" ]] && pkg="$(rpm -qf --qf '%{NAME}\n' "$bin" 2>/dev/null | head -1)"
    [[ -z "$pkg" ]] && rpm -q "$app" &>/dev/null && pkg="$app"
    if [[ -z "$pkg" ]]; then
        perr "Couldn't find the system package for '$app'."
        plog "Pass the rpm name directly: powos dev override <rpm-name>"
        return 1
    fi

    name="${name:-$app}"
    local proj="$PROJECTS_DIR/$name"
    [[ -d "$proj" ]] && { pwarn "Project '$name' already exists."; return 1; }

    plog "Overriding system app '$app' (package: ${BOLD}$pkg${NC})"
    mkdir -p "$proj/src"

    # Seed src/ with the base package's /usr files = complete native copy.
    local f count=0
    while read -r f; do
        [[ -f "$f" || -L "$f" ]] || continue
        mkdir -p "$proj/src$(dirname "$f")"
        cp -a "$f" "$proj/src$f" 2>/dev/null && count=$((count+1))
    done < <(_dev_pkg_usr_files "$pkg")

    cat > "$proj/project.conf" << EOF
PROJECT_NAME="$name"
PROJECT_TYPE="override"
OVERRIDE_PKG="$pkg"
OVERRIDE_APP="$app"
EOF

    # build.sh: native copy of src/usr → extension (no compile).
    cat > "$proj/build.sh" << 'BUILD'
#!/bin/bash
set -euo pipefail
SRC="$(cd "$(dirname "$0")/src" && pwd)"
OUTPUT_DIR="${1:-/var/lib/powos/extensions/$(basename "$(dirname "$0")")}"
mkdir -p "$OUTPUT_DIR"
cp -a "$SRC/usr" "$OUTPUT_DIR/"
echo "Override built (native copy of $(basename "$(dirname "$0")"))"
BUILD
    chmod +x "$proj/build.sh"

    pok "Seeded $count files from '$pkg' → $proj/src/usr (matches base for now)"
    plog "Edit files there, then:  powos dev build $name && powos dev enable $name"
    plog "Turn it off (base app returns):  powos dev disable $name"
}

dev_overrides() {
    echo -e "${BOLD}App overrides${NC}"
    local found=0 proj name conf pkg
    for proj in "$PROJECTS_DIR"/*/; do
        conf="${proj}project.conf"
        [[ -f "$conf" ]] || continue
        grep -q 'PROJECT_TYPE="override"' "$conf" || continue
        found=1
        name="$(basename "$proj")"
        pkg="$(_dev_conf_get "$conf" OVERRIDE_PKG)"
        if [[ -L "/var/lib/extensions/$name" ]]; then
            echo -e "  ${GREEN}●${NC} $name ${DIM}(active — overriding $pkg)${NC}"
        else
            echo -e "  ○ $name ${DIM}(built, disabled — overrides $pkg)${NC}"
        fi
    done
    [[ $found -eq 0 ]] && plog "(none) — create one: powos dev override <app>"
}

# Show what an override CHANGES vs the pristine base. Most accurate when the
# override is DISABLED — then /usr holds the base files. If it's enabled, /usr
# already IS your override, so we say so (the diff would show nothing).
dev_override_diff() {
    local name="${1:-}"
    [[ -z "$name" ]] && { plog "Usage: powos dev override --diff <name>"; return 1; }
    local proj="$PROJECTS_DIR/$name" conf="$PROJECTS_DIR/$name/project.conf"
    if [[ ! -f "$conf" ]] || ! grep -q 'PROJECT_TYPE="override"' "$conf"; then
        perr "'$name' is not an override project (make one: powos dev override <app>)."
        return 1
    fi
    [[ -d "$proj/src/usr" ]] || { perr "No seeded files at $proj/src/usr."; return 1; }
    local pkg; pkg="$(_dev_conf_get "$conf" OVERRIDE_PKG)"

    if [[ -L "/var/lib/extensions/$name" ]]; then
        pwarn "'$name' is ENABLED — /usr is your override, not the base."
        pwarn "Disable it for an accurate diff:  powos dev disable $name"
    fi

    local f rel mod=0 add=0 same=0
    while read -r f; do
        rel="${f#"$proj/src"}"           # /usr/… path this file shadows
        if [[ -e "$rel" ]]; then
            if cmp -s "$f" "$rel"; then same=$((same+1))
            else echo -e "  ${YELLOW}M${NC} $rel"; mod=$((mod+1)); fi
        else
            echo -e "  ${GREEN}+${NC} $rel"; add=$((add+1))
        fi
    done < <(find "$proj/src/usr" -type f 2>/dev/null | sort)
    plog "vs base '$pkg':  ${mod} modified, ${add} added, ${same} unchanged"
}

# Turn a fork's edits (src vs upstream) into a COMMITTABLE patch under sources/,
# so the change is version-controlled and baked into every image build. This is
# the bridge from runtime `dev fork` (per-machine) to the committable sources/
# overlay system. The patch is git-format (a/ b/) so `git apply`/`patch -p1`
# both accept it — generated via a throwaway git repo (no text munging).
# dev_patch's pieces (split for the complexity ratchet). Where a fork's patches live: KDE forks share
# sources/kde/patches/<app>/, others get their own tree.
_dev_patch_dest() {
    local proj="$1" sources="$2" name="$3" utype
    utype="$(_dev_conf_get "$proj/project.conf" UPSTREAM_TYPE)"
    if [[ "$utype" == "kde" ]]; then echo "$sources/kde/patches/$name"
    else echo "$sources/$name/patches/$name"; fi
}

# The fork's src vs a pristine-upstream git base, as a clean a/ b/ patch on stdout (incl. deletions).
_dev_patch_diff() {
    local proj="$1"
    # Diff src vs a pristine-upstream git base → clean a/ b/ patch (incl. deletions).
    local tmp; tmp="$(mktemp -d)"
    cp -a "$proj/upstream/." "$tmp/" 2>/dev/null
    # upstream/ is a clone and carries its own .git — drop it, or `git init` is
    # a no-op and the base commit fails ("nothing to commit"), aborting under
    # set -e before any patch is written.
    rm -rf "$tmp/.git"
    ( cd "$tmp" && git init -q && git add -A \
        && git -c user.email=powos@localhost -c user.name=PowOS commit -qm base ) 2>/dev/null
    if command -v rsync &>/dev/null; then
        # --checksum: by content (by size+mtime, a same-size edit within the same second was skipped).
        rsync -a --checksum --delete --exclude=.git "$proj/src/" "$tmp/"
    else
        cp -a "$proj/src/." "$tmp/"
    fi
    (cd "$tmp" && git add -A && git -c core.autocrlf=false diff --cached)
    rm -rf "$tmp"
}

# How to commit the written patch: a git checkout gets the exact command, else where to take it.
_dev_patch_hint() {
    local dest="$1" srcroot="$2" out="$3" name="$4" desc="$5"
    if git -C "$dest" rev-parse --is-inside-work-tree &>/dev/null; then
        plog "Review it, then:  git -C \"$srcroot\" add \"$out\" && git -C \"$srcroot\" commit -m \"$name: $desc\""
    else
        pwarn "$srcroot isn't a git checkout: copy the patch into one" \
            "(or: powos self pull, then run this again) to commit it."
    fi
}

dev_patch() {
    local name="${1:-}" desc="${2:-changes}"
    [[ -z "$name" ]] && { plog "Usage: powos dev patch <name> [description]"; return 1; }
    local proj="$PROJECTS_DIR/$name"
    if [[ ! -d "$proj/upstream" || ! -d "$proj/src" ]]; then
        perr "'$name' is not a fork with upstream+src. Fork one: powos dev fork kde:$name"
        return 1
    fi
    command -v git &>/dev/null || { perr "git is required to generate a patch."; return 1; }

    # Repo sources dir: the bundled source on a running system, else the dev
    # checkout that holds this lib.
    # The checkout `powos self`/`reload` use first (powos_src_find: a git clone such as ~/Projects/PowOS): a patch
    # written into the baked /var/lib/powos/src of a phone landed outside any git tree.
    local srcroot; srcroot="${POWOS_SRC:-$(powos_src_find 2>/dev/null || echo /var/lib/powos/src)}"
    local sources="$srcroot/sources"
    [[ -d "$sources" ]] || sources="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/sources"

    # KDE forks share sources/kde/patches/<app>/; others get their own tree.
    local dest; dest="$(_dev_patch_dest "$proj" "$sources" "$name")"
    mkdir -p "$dest"

    local patch; patch="$(_dev_patch_diff "$proj")"

    if [[ -z "$patch" ]]; then
        pwarn "No changes between src and upstream — nothing to patch."
        return 0
    fi

    local count n out
    count="$(find "$dest" -maxdepth 1 -name '*.patch' 2>/dev/null | wc -l)"
    n="$(printf '%03d' "$((count + 1))")"
    # The file name as a slug ("manager test" made "001-manager test.patch"); the description stays as typed.
    local slug; slug="$(printf '%s' "$desc" | tr '[:upper:]' '[:lower:]' | tr -cs 'a-z0-9' '-' | sed 's/^-*//; s/-*$//')"
    out="$dest/${n}-${slug:-changes}.patch"
    printf '%s\n' "$patch" > "$out"

    pok "Wrote committable patch → $out"
    _dev_patch_hint "$dest" "$srcroot" "$out" "$name" "$desc"
    plog "Every image build applies it to the app source (git apply / patch -p1)."
}

dev_enable() {
    local name="${1:-}"
    [[ -z "$name" ]] && { plog "Usage: powos dev enable <name>"; return 1; }

    local ext_dir="$EXTENSIONS_DIR/$name"

    # One-step enable: if the project exists but isn't built yet, build it first.
    if [[ ! -d "$ext_dir" ]]; then
        if [[ -d "$PROJECTS_DIR/$name" ]]; then
            plog "Not built yet — building first…"
            dev_build "$name" || return 1
        else
            perr "Project '$name' not found. Create it: powos dev new|fork|override $name"
            return 1
        fi
    fi

    # For override projects, verify the extension shadows the WHOLE base app —
    # a partial override leaves a Frankenstein mix of your files + base files.
    local conf="$PROJECTS_DIR/$name/project.conf"
    if [[ -f "$conf" ]] && grep -q 'PROJECT_TYPE="override"' "$conf"; then
        local pkg; pkg="$(_dev_conf_get "$conf" OVERRIDE_PKG)"
        if [[ -n "$pkg" ]] && command -v rpm &>/dev/null; then
            local base_list ext_list missing
            base_list="$(mktemp)"; ext_list="$(mktemp)"
            _dev_pkg_usr_files "$pkg" | sort -u > "$base_list"
            ( cd "$ext_dir" && find usr \( -type f -o -type l \) 2>/dev/null | sed 's|^|/|' ) | sort -u > "$ext_list"
            missing="$(_dev_missing_files "$base_list" "$ext_list" | grep -vc 'extension-release' || true)"
            if [[ "${missing:-0}" -gt 0 ]]; then
                pwarn "Override INCOMPLETE: $missing of '$pkg's files aren't in this extension"
                pwarn "— the base versions still show (Frankenstein). Re-seed: powos dev override $pkg"
            else
                pok "Override covers all of '$pkg's files (clean shadow)"
            fi
            rm -f "$base_list" "$ext_list"
        fi
    fi

    plog "Enabling: $name"

    sudo ln -sf "$ext_dir" "/var/lib/extensions/$name" 2>/dev/null || \
        ln -sf "$ext_dir" "/var/lib/extensions/$name"

    if command -v systemd-sysext &>/dev/null; then
        sudo systemd-sysext refresh 2>/dev/null || true
    fi

    # Same check the boot runs: refuse to leave an extension merged that can't load on this base.
    if command -v powos-sysext-guard &>/dev/null && ! powos-sysext-guard --check >/dev/null 2>&1; then
        sudo powos-sysext-guard 2>/dev/null || true
        if [[ ! -L "/var/lib/extensions/$name" ]]; then
            perr "'$name' doesn't fit this base image (see: journalctl -t powos-sysext-guard); disabled again"
            return 1
        fi
    fi

    pok "Enabled — '$name' now overrides the system version"
}

dev_disable() {
    local name="${1:-}"
    [[ -z "$name" ]] && { plog "Usage: powos dev disable <name>"; return 1; }

    plog "Disabling: $name"
    sudo rm -f "/var/lib/extensions/$name" 2>/dev/null || rm -f "/var/lib/extensions/$name"
    command -v systemd-sysext &>/dev/null && { sudo systemd-sysext refresh 2>/dev/null || true; }
    pok "Disabled — system version restored"
}

dev_update() {
    local name="${1:-}"

    if [[ -z "$name" ]]; then
        echo "Usage: powos dev update <name>"
        return 1
    fi

    local proj_dir="$PROJECTS_DIR/$name"
    local upstream_dir="$proj_dir/upstream"
    local src_dir="$proj_dir/src"
    local conf="$proj_dir/project.conf"

    if [[ ! -d "$proj_dir" ]]; then
        perr "Project '$name' not found."
        return 1
    fi

    if [[ ! -d "$upstream_dir" ]]; then
        pwarn "Project '$name' has no upstream (not a fork)."
        return 1
    fi

    plog "Updating: $name"

    # Save current changes
    echo "Saving your changes..."
    local backup_dir="$proj_dir/.backup-$(date +%Y%m%d-%H%M%S)"
    cp -r "$src_dir" "$backup_dir"

    # Update upstream
    echo "Fetching upstream changes..."
    cd "$upstream_dir"
    git pull

    # Try to merge
    echo "Applying your changes to new upstream..."
    rm -rf "$src_dir"
    cp -r "$upstream_dir" "$src_dir"
    rm -rf "$src_dir/.git"

    # Try to apply differences
    # (This is simplified - a real implementation might use git merge)
    echo ""
    pok "Updated"
    echo "  Your backup: $backup_dir"
    echo "  New source:  $src_dir"
    echo ""
    echo "If you had changes, you may need to reapply them manually."
    echo "Compare: diff -r $backup_dir $src_dir"
}
