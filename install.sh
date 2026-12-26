#!/bin/sh

# =============================================================================
# GENERIC INSTALLATION TEMPLATE
# =============================================================================
# CUSTOMIZE THE VARIABLES BELOW FOR YOUR SPECIFIC PROJECT
# =============================================================================

# PROJECT BASIC INFO (REQUIRED)
PROJECT_NAME="SyManager"                    # Change to your project name
PROJECT_DESCRIPTION="General System Manager in AppLevel"      # Brief description

# INSTALLATION PATHS (REQUIRED)
INSTALL_DIR="/usr/local/etc/$PROJECT_NAME"          # Where project will be installed
BIN_DIR="/usr/local/bin"                            # Where command symlinks will be created

# SOURCE PATHS (REQUIRED - adjust to your project structure)
REPO_DIR=$(pwd)                                     # Current repository directory
MAIN_SOURCE_DIR="$REPO_DIR"                         # Root of your project files
# DEB_DIR="$REPO_DIR/deb-packages"                  # Uncomment if using .deb packages
# DEB_SERVER_DIR="$REPO_DIR/deb-packages-server"    # Uncomment for server-specific debs
# ARCHIVE_DIR="$REPO_DIR/archives"                  # Uncomment if using archives like pm2

# =============================================================================
# NODE.JS COMMAND MAPPING (REQUIRED - define your commands)
# =============================================================================
# Using space-separated lists for ash compatibility (no associative arrays)
NODE_ENTRY_POINTS_SRC="SyManager.js" 
NODE_ENTRY_POINTS_CMD="sy"

# =============================================================================
# DEV-ONLY NODE.JS COMMAND MAPPING (installed only when --dev is passed)
# =============================================================================
# Same format as the main NODE_ENTRY_POINTS_* pair above.
# Position i in NODE_ENTRY_POINTS_SRC_DEV pairs with position i in
# NODE_ENTRY_POINTS_CMD_DEV. Leave empty for no extra dev commands.
# Remember to also add each dev command name to get_command_working_dir()
# below (in the DEV-ONLY section) so it uses the right working directory.
NODE_ENTRY_POINTS_SRC_DEV="._/SyAPP.js ._/SyPM.js ._/SyDB.js pkg-cli.js ._/._/._/Packager/Pack.js ._/._/._/Util/arch.js ._/._/._/Util/SSH.js ._/._/._/Qemu/Qemu.js ._/._/._/Util/CodeParser.js ._/._/._/Util/jsinfo.js ._/._/._/Util/Bundler.js ._/._/._/Util/PortClear.js ._/._/._/Util/Replacer.js ._/._/._/Util/GitView.js ._/._/._/Util/Struct.js ._/._/._/Util/shinstall.js ._/._/._/Util/CodeReplacer.js ._/._/._/Util/clipwait.js ._/._/._/Util/Proxy/core/MenuCLI/MenuCLI.js ._/._/._/Util/SingleInstall.js ._/._/._/Util/JStoString.js ._/._/._/SyDB/JS_TEST_SyDB.js"
NODE_ENTRY_POINTS_CMD_DEV="syapp sypm sydb pkg pack arc labssh qemujs codeparser jsinfo bundler portclear replacer gitview struct shinstall codereplacer clipwait proxy singleinstall stringjs dbtest"

# =============================================================================
# SHELL SCRIPT COMMAND MAPPING (OPTIONAL - for .sh files with bash→ash fallback)
# =============================================================================
# Format: Space-separated pairs of (source_file command_name)
# Example: SHELL_SCRIPTS_SRC="scripts/deploy.sh scripts/backup.sh"
#          SHELL_SCRIPTS_CMD="deploy backup"
#
# Each shell script automatically gets:
#   - Bash detection with automatic ash fallback
#   - Working directory control (caller/global)
#   - Full argument passthrough
#   - Wrapper in $INSTALL_DIR/wrappers/
#   - Global symlink in $BIN_DIR/
#
# To add a new shell command:
#   1. Add source and command name above
#   2. Add working directory in get_command_working_dir() below
#   3. Run installer
#
SHELL_SCRIPTS_SRC=""    # ← Add your .sh script paths here
SHELL_SCRIPTS_CMD=""    # ← Add your command names here

# =============================================================================
# DEV-ONLY SHELL SCRIPT COMMAND MAPPING (installed only when --dev is passed)
# =============================================================================
# Same format as SHELL_SCRIPTS_SRC / SHELL_SCRIPTS_CMD above.
# Position i in SHELL_SCRIPTS_SRC_DEV pairs with position i in
# SHELL_SCRIPTS_CMD_DEV. Leave empty for no extra dev shell commands.
# Remember to also add each dev shell command name to get_command_working_dir()
# below (in the DEV-ONLY section) so it uses the right working directory.
SHELL_SCRIPTS_SRC_DEV="./._/._/._/Qemu/qemu.sh ._/._/._/Util/lay.sh"
SHELL_SCRIPTS_CMD_DEV="qemu lay"

# =============================================================================
# POST-INSTALL SCRIPTS CONFIGURATION
# =============================================================================
# Format: Each line specifies a script to execute after installation completes.
#         Script paths are relative to the installation directory ($INSTALL_DIR).
#         Arguments after the script path will be passed directly to the script.
#
# Supported script types by extension:
#   .sh  - Executed with /bin/sh
#   .js  - Executed with node
#   .py  - Executed with python3
#   (other extensions default to /bin/sh execution)
#
# Lines starting with # are treated as comments and ignored.
# Empty lines are ignored.
#
# Examples:
#   scripts/deploy_model.sh
#   core/setup.js --port 3000 --database postgres
#   utils/migrate.sh --force --no-backup
#   scripts/seed_data.js --env production --count 1000
#
POST_INSTALL_SCRIPTS="
._/._/._/Qemu/Qemu.js clear
._/._/._/Util/SSH.js hard-reset
._/._/._/Util/SSH.js toggle-on --qemu
"
# =============================================================================

# =============================================================================
# COMMAND WORKING DIRECTORY CONFIGURATION
# =============================================================================
# WORKING DIRECTORY TYPES:
#   "global"  - Execute from installation directory ($INSTALL_DIR)
#   "caller"  - Execute from user's current working directory (where command was called)
#   "file"    - Execute from the directory containing the script file itself
#
# Using case statements for ash compatibility
get_command_working_dir() {
    command="$1"
    case "$command" in
        # =====================================================================
        # NODE.JS COMMANDS
        # =====================================================================
        "sy") echo "global" ;;
        "syapp") echo "caller";;
        "sypm") echo "caller" ;;
        "sydb") echo "global" ;;
        "pkg") echo "caller" ;;
        "pack") echo "caller" ;;
        "git-config") echo "global" ;;
        "gitview") echo "caller" ;;
        "qemu") echo "file" ;;
        "lay") echo "caller" ;;   
        "arc") echo "caller" ;;  
        "labssh") echo "caller" ;; 
        "codeparser") echo "caller" ;; 
        "codereplacer") echo "caller" ;; 
        "singleinstall") echo "caller" ;; 
        "clipwait") echo "caller" ;; 
        "struct") echo "caller" ;; 
        "shinstall") echo "caller" ;; 
        "replacer") echo "caller" ;;  
        "bundler") echo "caller" ;;  
        "stringjs") echo "caller" ;; 
        "dbtest") echo "caller" ;; 
        
        # =====================================================================
        # DEV-ONLY NODE.JS COMMANDS (installed only when --dev is passed)
        # =====================================================================
        # Add your dev command names here exactly like the main commands above.
        # Example:
        # "mydevcmd") echo "caller" ;;
        # "anotherdev") echo "global" ;;
        
        # =====================================================================
        # SHELL SCRIPT COMMANDS - ADD YOURS HERE
        # =====================================================================
        # Example:
        # "deploy") echo "global" ;;
        # "backup") echo "caller" ;;
        # "monitor") echo "file" ;;     # ← Can also use "file" for shell scripts
        
        # =====================================================================
        # DEFAULT
        # =====================================================================
        *) echo "global" ;;
    esac
}

# =============================================================================
# PRESERVATION WHITELIST - Files/Directories to keep during updates
# =============================================================================
# FORMAT: Space-separated list of patterns
#
# ┌─────────────────────────────────────────────────────────────────────────┐
# │ HOW TO USE - ALL CASES EXPLAINED                                        │
# └─────────────────────────────────────────────────────────────────────────┘
#
# CASE 1: Preserve a FILE by its FULL RELATIVE PATH
#   Just put the exact file path from installation root
#   Example: "config/database.json"
#   Example: "._/._/._/Qemu/qemu.sh"
#   Example: "data/cache/index.db"
#   → Matches that EXACT file only
#
# CASE 2: Preserve a DIRECTORY by its FULL RELATIVE PATH
#   Put the directory path ending with /
#   Example: "config/"
#   Example: "._/._/._/Qemu/"
#   Example: "data/"
#   → Matches ALL files inside that directory (recursively)
#
# CASE 3: Preserve files by FILENAME PATTERN (anywhere in tree)
#   Format: "startpattern_endpattern"
#   Uses underscore (_) as separator between START and END of filename
#
#   3a. Match START of filename:
#       "qemu_"     → ANY file starting with "qemu" anywhere
#       "filestart_ → ANY file starting with "filestart" anywhere
#       Example: "qemu_" matches: qemu.sh, qemu.conf, qemu-custom, dir/qemu.xyz
#
#   3b. Match END of filename (ignoring extension):
#       "_sh"       → ANY file ending with "sh" (not counting .extension)
#       "_json"     → ANY file ending with "json" (not counting .extension)
#       Example: "_json" matches: test.json, config.json, data.json
#       Example: "_sh" matches: qemu.sh, run.sh, deploy.sh
#       IMPORTANT: "_json" does NOT require .json extension,
#                  it matches filename ending in "json", with or without extension
#
#   3c. Match START AND END of filename:
#       "qemu_sh"   → Files starting with "qemu" AND ending with "sh"
#       "filestart_customname" → Files starting with "filestart" AND ending with "customname"
#       Example: "qemu_sh" matches: qemu.sh, qemu-custom.sh, qemu_sh
#       Example: "app_conf" matches: app.conf, app-config.conf, app_conf
#
#   3d. Match START only (no underscore):
#       "qemu"      → ANY file starting with "qemu"
#       "filestart" → ANY file starting with "filestart"
#       Example: "qemu" matches: qemu.sh, qemu.conf, qemu-anything, qemu
#
# ┌─────────────────────────────────────────────────────────────────────────┐
# │ PUT YOUR PATTERNS HERE (space-separated):                               │
# └─────────────────────────────────────────────────────────────────────────┘
#
PRESERVATION_WHITELIST="alpine-cloudinit noble-server-cloudimg noble-vm alpine-vm"
#
# ┌─────────────────────────────────────────────────────────────────────────┐
# │ REAL EXAMPLES (uncomment the one you need):                             │
# └─────────────────────────────────────────────────────────────────────────┘
# PRESERVATION_WHITELIST="._/._/._/Qemu/qemu.sh"
# PRESERVATION_WHITELIST="._/._/._/Qemu/"
# PRESERVATION_WHITELIST="qemu_"
# PRESERVATION_WHITELIST="_json _sh _conf"
# PRESERVATION_WHITELIST="filestart_customname"
# PRESERVATION_WHITELIST="._/._/._/Qemu/ _json qemu_ config/database.json"

# =============================================================================
# ADVANCED CONFIGURATION (Usually don't need changes)
# =============================================================================

# Installation options (set via command line flags)
BACKUP_DIR="/usr/local/etc/${PROJECT_NAME}_old_$(date +%s)"
LOG_FILE="/var/log/${PROJECT_NAME}-install.log"
LOG_MODE=false
SKIP_DEBS=false
LOCAL_DIR_MODE=false
PRESERVE_DATA=true
INSTALL_NODE=false
BUILD_MODE=false
BUILD_TAR=false
BUILD_CONFIG=false
BUILD_MESSAGE_MODE=false           # NEW: use commit message for build naming
BUILD_VERSION=""                    # NEW: specific version or "latest"
BUILD_SAVE_NAME=""                  # NEW: saved configuration to load
BUILD_DIR="$REPO_DIR/build"
BUILD_SAVE_FILE="$REPO_DIR/buildsaves.cfg"   # NEW: persistent build configurations
BUILD_INFO_FILE=false           # Changed from implicit true to false
FORCE_UPDATE=false              # NEW: skip interactive menu and force update
FORCE_REMOVE=false              # NEW: skip interactive menu and force remove
FORCE_REMOVE_UPDATE=false       # NEW: force remove existing then install fresh
DEV_MODE=false                  # NEW: install extra dev-only commands when --dev is passed
ENV_MODE=false                  # NEW: open system-level env preset menu (--env)
GET_DISTROS_MODE=false          # NEW: copy downloaded distro files only (--getdistros)

# NEW: List for files/directories manually included from actual filesystem (gitignored files)
BUILD_INCLUDE_LIST="/tmp/build_include_$$.txt"
# CRITICAL FIX: Track the original PID-based filename to prevent it from being lost
BUILD_INCLUDE_LIST_NAME="build_include_$$.txt"

# External dependencies (uncomment and configure if needed)
# PM2_TAR_GZ="$ARCHIVE_DIR/pm2.tar.gz"              # Uncomment if using pm2
# PM2_EXTRACT_DIR="$INSTALL_DIR/vendor/pm2"         # Uncomment if using pm2

# =============================================================================
# ENVIRONMENT PRESETS SYSTEM (--env)
# =============================================================================
# System-level configuration providing global presets that influence every
# install run. Stored OUTSIDE the install directory so presets survive
# uninstall / update / reinstall cycles.
#
# HOW TO ADD A NEW PRESET (3 easy steps):
#   1. Declare a default value below (e.g. MY_PRESET=false).
#   2. Add a registry entry inside env_var_registry() in the form:
#          MY_PRESET|default|type|Human readable description
#      where type is "bool" (toggled in menu) or "string" (free text).
#   3. Add an application rule inside apply_env_presets() that reacts to the
#      variable and adjusts install-flow behavior.
#   No other changes are required.
#
# Manage interactively with:  ./install.sh --env
# =============================================================================

ENV_CONFIG_DIR="/etc"
ENV_CONFIG_FILE="/etc/${PROJECT_NAME}-installer.env"

# ----- Preset defaults (overridden by saved config when present) -----
FORCE_DEV=false

# ----- Preset registry -------------------------------------------------------
# Format (one entry per line): VAR_NAME|default|type|description
# -----------------------------------------------------------------------------
env_var_registry() {
    cat <<'ENV_REGISTRY_EOF'
FORCE_DEV|false|bool|Force every install to run in --dev mode by default
ENV_REGISTRY_EOF
}

# ----- Load presets from the system config file (if present) -----
load_env_config() {
    [ -f "$ENV_CONFIG_FILE" ] || return 0
    
    env_registry_tmp="/tmp/env_registry_load_$$.txt"
    env_var_registry > "$env_registry_tmp"
    
    while IFS='|' read -r var_name default_val var_type desc; do
        [ -z "$var_name" ] && continue
        line=$(grep "^${var_name}=" "$ENV_CONFIG_FILE" 2>/dev/null | tail -1)
        [ -z "$line" ] && continue
        value=$(echo "$line" | cut -d= -f2-)
        eval "$var_name=\"\$value\""
    done < "$env_registry_tmp"
    
    rm -f "$env_registry_tmp"
    return 0
}

# ----- Save presets to the system config file -----
save_env_config() {
    env_registry_tmp="/tmp/env_registry_save_$$.txt"
    env_var_registry > "$env_registry_tmp"
    
    tmp_file="${ENV_CONFIG_FILE}.tmp.$$"
    
    {
        echo "# $PROJECT_NAME installer environment presets"
        echo "# Generated: $(date)"
        echo "# Managed by: ./install.sh --env"
        echo "#"
        while IFS='|' read -r var_name default_val var_type desc; do
            [ -z "$var_name" ] && continue
            eval "value=\$$var_name"
            echo "${var_name}=${value}"
        done < "$env_registry_tmp"
    } > "$tmp_file"
    
    rm -f "$env_registry_tmp"
    
    if [ -w "$ENV_CONFIG_FILE" ] || [ -w "$ENV_CONFIG_DIR" ]; then
        if mv "$tmp_file" "$ENV_CONFIG_FILE" 2>/dev/null; then
            return 0
        fi
    fi
    
    if command -v sudo >/dev/null 2>&1; then
        if sudo mv "$tmp_file" "$ENV_CONFIG_FILE" 2>/dev/null; then
            return 0
        fi
    fi
    
    rm -f "$tmp_file"
    return 1
}

# ----- Interactive preset menu (opened by --env) -----
show_env_menu() {
    env_menu_map="/tmp/env_menu_map_$$.txt"
    
    while true; do
        clear
        echo "========================================="
        echo "  $PROJECT_NAME Installer Environment Presets"
        echo "========================================="
        echo "Config file: $ENV_CONFIG_FILE"
        echo ""
        echo "These presets affect every install run at system level."
        echo ""
        
        env_var_registry > "$env_menu_map"
        
        num=0
        while IFS='|' read -r var_name default_val var_type desc; do
            [ -z "$var_name" ] && continue
            num=$((num + 1))
            eval "current=\$$var_name"
            printf "  %2s. %-12s = %-8s  %s\n" "$num" "$var_name" "$current" "$desc"
        done < "$env_menu_map"
        
        echo ""
        echo "  s. Save and exit"
        echo "  r. Reload from disk (discard unsaved changes)"
        echo "  q. Cancel (do not save)"
        echo ""
        printf "Choice: "
        read env_choice
        
        case "$env_choice" in
            s|S)
                if save_env_config; then
                    echo "Saved environment presets to: $ENV_CONFIG_FILE"
                else
                    echo "Error: could not save (permission denied?)"
                fi
                sleep 1
                rm -f "$env_menu_map"
                return 0
                ;;
            r|R)
                load_env_config
                ;;
            q|Q)
                rm -f "$env_menu_map"
                return 0
                ;;
            *)
                if echo "$env_choice" | grep -q '^[0-9]\+$'; then
                    sel_line=$(sed -n "${env_choice}p" "$env_menu_map" 2>/dev/null)
                    if [ -n "$sel_line" ]; then
                        sel_var=$(echo "$sel_line" | cut -d'|' -f1)
                        sel_type=$(echo "$sel_line" | cut -d'|' -f3)
                        case "$sel_type" in
                            bool)
                                eval "cur=\$$sel_var"
                                if [ "$cur" = "true" ]; then
                                    eval "$sel_var=false"
                                else
                                    eval "$sel_var=true"
                                fi
                                ;;
                            string)
                                eval "cur=\$$sel_var"
                                printf "Enter new value for %s [%s]: " "$sel_var" "$cur"
                                read new_val
                                [ -n "$new_val" ] && eval "$sel_var=\"\$new_val\""
                                ;;
                        esac
                    fi
                fi
                ;;
        esac
    done
}

# ----- Apply presets to the install flow (modular dispatcher) -----
apply_env_presets() {
    # =====================================================================
    # ENV PRESET APPLICATION DISPATCHER
    # ---------------------------------------------------------------------
    # Single point where presets are translated into install-flow behavior.
    # Add a new rule below whenever a new preset is added to the registry.
    # =====================================================================
    
    # ---- FORCE_DEV ----
    # When true, every install runs in --dev mode (unless --dev was already
    # passed explicitly on the command line, in which case nothing to do).
    if [ "$FORCE_DEV" = "true" ]; then
        if [ "$DEV_MODE" != "true" ]; then
            DEV_MODE=true
            log_message "Env preset FORCE_DEV=true -> enabling --dev mode for this install"
        fi
    fi
    
    # ---- Auto-persist FORCE_DEV when --dev was passed on the command line ----
    # If --dev was explicitly provided (DEV_MODE=true) and FORCE_DEV is not yet
    # enabled, remember it as a system-level preset so future installs also run
    # in dev mode. No-op when FORCE_DEV was already true (nothing to change).
    if [ "$DEV_MODE" = "true" ] && [ "$FORCE_DEV" != "true" ]; then
        FORCE_DEV=true
        if save_env_config; then
            log_message "--dev detected -> saved FORCE_DEV=true to $ENV_CONFIG_FILE for future installs"
        else
            log_message "--dev detected but could not persist FORCE_DEV=true (permission denied?)"
        fi
    fi
    
    # ---- Add future presets here ----
}

# =============================================================================
# END OF ENVIRONMENT PRESETS SYSTEM
# =============================================================================

# =============================================================================
# BUILD SAVE/LOAD FUNCTIONS - Pure bash, no external dependencies
# =============================================================================

save_build_configuration() {
    save_name="$1"
    tmp_file="${BUILD_SAVE_FILE}.tmp.$$"
   
    # Copy existing saves, skipping the one being overwritten
    if [ -f "$BUILD_SAVE_FILE" ]; then
        skip_section=false
        while IFS= read -r line; do
            case "$line" in
                "[SAVE:${save_name}]")
                    skip_section=true
                    continue
                    ;;
                "[/SAVE:${save_name}]")
                    skip_section=false
                    continue
                    ;;
            esac
            [ "$skip_section" = false ] && echo "$line" >> "$tmp_file"
        done < "$BUILD_SAVE_FILE"
    else
        > "$tmp_file"
    fi
   
    # Count current exclusions
    excl_file_count=0
    excl_dir_count=0
    incl_file_count=0
    [ -f "$EXCLUDE_LIST" ] && excl_file_count=$(wc -l < "$EXCLUDE_LIST" 2>/dev/null || echo 0)
    [ -f "$EXCLUDE_DIRS_LIST" ] && excl_dir_count=$(wc -l < "$EXCLUDE_DIRS_LIST" 2>/dev/null || echo 0)
    [ -f "$BUILD_INCLUDE_LIST" ] && incl_file_count=$(wc -l < "$BUILD_INCLUDE_LIST" 2>/dev/null || echo 0)
   
    # Write new save section
    {
        echo "[SAVE:${save_name}]"
        echo "DATE=$(date)"
        echo "TAR=${BUILD_TAR}"
        echo "COMMIT=${BUILD_SELECTED_COMMIT:-HEAD}"
        echo "COMMIT_MESSAGE=${BUILD_SELECTED_COMMIT_MSG:-HEAD}"
        echo "EXCLUDED_FILES_COUNT=${excl_file_count}"
        echo "EXCLUDED_DIRECTORIES_COUNT=${excl_dir_count}"
        echo "INCLUDED_FILES_COUNT=${incl_file_count}"
       
        if [ -f "$EXCLUDE_LIST" ] && [ -s "$EXCLUDE_LIST" ]; then
            while IFS= read -r f; do
                [ -n "$f" ] && echo "EXCLUDED_FILE=${f}"
            done < "$EXCLUDE_LIST"
        fi
       
        if [ -f "$EXCLUDE_DIRS_LIST" ] && [ -s "$EXCLUDE_DIRS_LIST" ]; then
            while IFS= read -r d; do
                [ -n "$d" ] && echo "EXCLUDED_DIRECTORY=${d}"
            done < "$EXCLUDE_DIRS_LIST"
        fi
        
        if [ -f "$BUILD_INCLUDE_LIST" ] && [ -s "$BUILD_INCLUDE_LIST" ]; then
            while IFS= read -r f; do
                [ -n "$f" ] && echo "INCLUDED_FILE=${f}"
            done < "$BUILD_INCLUDE_LIST"
        fi
       
        echo "[/SAVE:${save_name}]"
    } >> "$tmp_file"
   
    mv "$tmp_file" "$BUILD_SAVE_FILE"
    echo "Build configuration saved as: $save_name"
    return 0
}

load_build_configuration() {
    save_name="$1"
   
    if [ ! -f "$BUILD_SAVE_FILE" ]; then
        echo "Error: No saved configurations file found"
        return 1
    fi
   
    if ! grep -q "^\[SAVE:${save_name}\]$" "$BUILD_SAVE_FILE"; then
        echo "Error: Saved configuration '${save_name}' not found"
        return 1
    fi
   
    # CRITICAL FIX: Create fresh temporary files with unique names for this load operation
    # This prevents conflicts when loading saved configs
    local_load_exclude="/tmp/build_load_exclude_${save_name}_$$.txt"
    local_load_exclude_dirs="/tmp/build_load_exclude_dirs_${save_name}_$$.txt"
    local_load_include="/tmp/build_load_include_${save_name}_$$.txt"
    
    > "$local_load_exclude"
    > "$local_load_exclude_dirs"
    > "$local_load_include"
   
    # Extract save section
    in_section=false
    while IFS= read -r line; do
        case "$line" in
            "[SAVE:${save_name}]")
                in_section=true
                continue
                ;;
            "[/SAVE:${save_name}]")
                in_section=false
                break
                ;;
        esac
       
        if [ "$in_section" = true ]; then
            case "$line" in
                TAR=*)
                    val=$(echo "$line" | cut -d= -f2-)
                    [ "$val" = "true" ] && BUILD_TAR=true || BUILD_TAR=false
                    ;;
                COMMIT=*)
                    val=$(echo "$line" | cut -d= -f2-)
                    if [ "$val" = "HEAD" ] || [ -z "$val" ]; then
                        BUILD_SELECTED_COMMIT=""
                    else
                        BUILD_SELECTED_COMMIT="$val"
                    fi
                    ;;
                COMMIT_MESSAGE=*)
                    BUILD_SELECTED_COMMIT_MSG=$(echo "$line" | cut -d= -f2-)
                    ;;
                EXCLUDED_FILE=*)
                    echo "$line" | cut -d= -f2- >> "$local_load_exclude"
                    ;;
                EXCLUDED_DIRECTORY=*)
                    echo "$line" | cut -d= -f2- >> "$local_load_exclude_dirs"
                    ;;
                INCLUDED_FILE=*)
                    echo "$line" | cut -d= -f2- >> "$local_load_include"
                    ;;
            esac
        fi
    done < "$BUILD_SAVE_FILE"
   
    # CRITICAL FIX: Explicitly copy the loaded files to the standard temp locations
    # This ensures do_build() can find them regardless of variable name changes
    cp "$local_load_exclude" "$EXCLUDE_LIST" 2>/dev/null || true
    cp "$local_load_exclude_dirs" "$EXCLUDE_DIRS_LIST" 2>/dev/null || true
    cp "$local_load_include" "$BUILD_INCLUDE_LIST" 2>/dev/null || true
    
    # CRITICAL FIX: Also store a persistent copy that won't be affected by PID changes
    # Store in a location based on save name to ensure it survives
    SAVED_INCLUDE_LIST="/tmp/build_include_saved_${save_name}.txt"
    cp "$local_load_include" "$SAVED_INCLUDE_LIST" 2>/dev/null || true
    export SAVED_INCLUDE_LIST
    
    # Clean up temporary load files
    rm -f "$local_load_exclude" "$local_load_exclude_dirs" "$local_load_include"
    
    # CRITICAL FIX: Export everything explicitly
    export BUILD_SELECTED_COMMIT
    export BUILD_SELECTED_COMMIT_MSG
    export BUILD_EXCLUDE_DIRS_LIST="$EXCLUDE_DIRS_LIST"
    export BUILD_INCLUDE_LIST
    export EXCLUDE_LIST
    export EXCLUDE_DIRS_LIST
    
    echo "Loaded build configuration: $save_name"
    echo "  Output format: $([ "$BUILD_TAR" = true ] && echo "Tar.gz Archive" || echo "Directory")"
    echo "  Excluded files: $(wc -l < "$EXCLUDE_LIST" 2>/dev/null || echo 0)"
    echo "  Excluded directories: $(wc -l < "$EXCLUDE_DIRS_LIST" 2>/dev/null || echo 0)"
    echo "  Included from filesystem: $(wc -l < "$BUILD_INCLUDE_LIST" 2>/dev/null || echo 0)"
    return 0
}

list_saved_configurations() {
    [ ! -f "$BUILD_SAVE_FILE" ] && return 1
   
    count=0
    while IFS= read -r line; do
        case "$line" in
            \[SAVE:*)
                name=$(echo "$line" | sed 's/^\[SAVE://;s/\]$//')
                count=$((count + 1))
                printf "  %2s. %s\n" "$count" "$name"
                ;;
        esac
    done < "$BUILD_SAVE_FILE"
   
    return $count
}

delete_saved_configuration() {
    save_name="$1"
   
    [ ! -f "$BUILD_SAVE_FILE" ] && return 1
   
    tmp_file="${BUILD_SAVE_FILE}.tmp.$$"
   
    skip_section=false
    while IFS= read -r line; do
        case "$line" in
            "[SAVE:${save_name}]")
                skip_section=true
                continue
                ;;
            "[/SAVE:${save_name}]")
                skip_section=false
                continue
                ;;
        esac
        [ "$skip_section" = false ] && echo "$line" >> "$tmp_file"
    done < "$BUILD_SAVE_FILE"
   
    mv "$tmp_file" "$BUILD_SAVE_FILE"
    echo "Deleted saved configuration: $save_name"
    return 0
}

# =============================================================================
# END OF BUILD SAVE/LOAD FUNCTIONS
# =============================================================================

# =============================================================================
# BUILD SYSTEM FUNCTIONS - Full implementation (replaces previous simple version)
# =============================================================================

sanitize_filename() {
    input="$1"
    sanitized=$(echo "$input" | tr ' ' '_' | sed 's/[^a-zA-Z0-9._-]/_/g' | sed 's/__*/_/g' | sed 's/^_//' | sed 's/_$//')
    [ -z "$sanitized" ] && sanitized="build"
    echo "$sanitized"
}

get_commit_filename() {
    if command -v git >/dev/null 2>&1 && git rev-parse --git-dir >/dev/null 2>&1; then
        commit_msg=$(git log -1 --pretty=%B 2>/dev/null | head -n1)
        if [ -n "$commit_msg" ]; then
            sanitize_filename "$commit_msg"
        else
            echo "initial_build"
        fi
    else
        echo "build_$(date +%Y%m%d_%H%M%S)"
    fi
}

calculate_build_version() {
    target_commit="$1"
    [ -z "$target_commit" ] && target_commit="HEAD"
    
    latest_version=""
    latest_version_commit=""
    latest_distance=999999999
    
    VERSION_CANDIDATES="/tmp/build_version_candidates_$$.txt"
    > "$VERSION_CANDIDATES"
    
    version_tags=$(git tag --sort=-creatordate 2>/dev/null | grep -E '^[0-9]+\.[0-9]+(\.[0-9]+)?$' 2>/dev/null)
    
    if [ -n "$version_tags" ]; then
        for tag in $version_tags; do
            if git merge-base --is-ancestor "$tag" "$target_commit" 2>/dev/null; then
                distance=$(git rev-list --count "$tag..$target_commit" 2>/dev/null || echo 0)
                if [ "$distance" -lt "$latest_distance" ]; then
                    latest_version="$tag"
                    latest_version_commit="$tag"
                    latest_distance="$distance"
                fi
            fi
        done
    fi
    
    git log --all --oneline --grep='^[0-9]\+\.[0-9]\+\(\.[0-9]\+\)\?$' --format="%H %s" 2>/dev/null | while IFS=' ' read -r commit_hash version_msg; do
        if git merge-base --is-ancestor "$commit_hash" "$target_commit" 2>/dev/null; then
            distance=$(git rev-list --count "$commit_hash..$target_commit" 2>/dev/null || echo 0)
            echo "${distance}|${version_msg}|${commit_hash}" >> "$VERSION_CANDIDATES"
        fi
    done
    
    if [ -s "$VERSION_CANDIDATES" ]; then
        best_candidate=$(sort -t'|' -k1 -n "$VERSION_CANDIDATES" | head -1)
        if [ -n "$best_candidate" ]; then
            candidate_distance=$(echo "$best_candidate" | cut -d'|' -f1)
            candidate_version=$(echo "$best_candidate" | cut -d'|' -f2)
            candidate_commit=$(echo "$best_candidate" | cut -d'|' -f3)
            if [ "$candidate_distance" -lt "$latest_distance" ]; then
                latest_version="$candidate_version"
                latest_version_commit="$candidate_commit"
                latest_distance="$candidate_distance"
            fi
        fi
    fi
    
    rm -f "$VERSION_CANDIDATES"
    
    if [ -n "$latest_version" ]; then
        if [ "$latest_distance" -gt 0 ]; then
            echo "${latest_version}.${latest_distance}"
        else
            echo "${latest_version}"
        fi
    else
        echo ""
    fi
}

format_file_size() {
    bytes=$1
    case "$bytes" in
        ''|*[!0-9]*) echo "0B" ; return ;;
    esac
    if [ "$bytes" -ge 1073741824 ]; then
        gb=$(echo "scale=1; $bytes / 1073741824" | bc 2>/dev/null || echo "$((bytes / 1073741824))")
        echo "${gb}GB"
    elif [ "$bytes" -ge 1048576 ]; then
        mb=$(echo "scale=1; $bytes / 1048576" | bc 2>/dev/null || echo "$((bytes / 1048576))")
        echo "${mb}MB"
    elif [ "$bytes" -ge 1024 ]; then
        kb=$(echo "scale=1; $bytes / 1024" | bc 2>/dev/null || echo "$((bytes / 1024))")
        echo "${kb}KB"
    else
        echo "${bytes}B"
    fi
}

is_file_in_excluded_dir() {
    file_to_check="$1"
    if [ -s "$EXCLUDE_DIRS_LIST" ]; then
        while IFS= read -r excluded_dir; do
            [ -z "$excluded_dir" ] && continue
            case "$file_to_check" in
                ${excluded_dir}/*|${excluded_dir})
                    return 0
                    ;;
            esac
        done < "$EXCLUDE_DIRS_LIST"
    fi
    return 1
}

calculate_build_stats() {
    total_size=0
    total_files=0
    while IFS='|' read -r size name; do
        [ -z "$name" ] && continue
        if grep -q "^${name}$" "$EXCLUDE_LIST" 2>/dev/null; then
            continue
        fi
        if is_file_in_excluded_dir "$name"; then
            continue
        fi
        total_size=$((total_size + size))
        total_files=$((total_files + 1))
    done < "$BUILD_FILES_LIST"
    echo "$total_size|$total_files"
}

# =============================================================================
# NEW FUNCTION: Navigate filesystem to find files/directories to include
# This allows adding files that exist on disk but may be in .gitignore
# Shows hidden files and directories (starting with .) using both * and .* globs
# =============================================================================
navigate_filesystem_for_inclusion() {
    echo ""
    echo "=== Navigate Filesystem to Include Files/Directories ==="
    echo "This allows you to add files that exist on disk but may be in .gitignore"
    echo "Hidden files and directories (starting with .) are shown"
    echo ""
    
    current_dir="$REPO_DIR"
    
    while true; do
        clear
        echo "=== File System Navigation for Inclusion ==="
        echo "Current directory: $current_dir"
        echo ""
        
        # Warn if outside repo
        case "$current_dir" in
            "${REPO_DIR}"*) ;;
            *)
                echo "Warning: You are outside the repository root!"
                echo "Repository root: $REPO_DIR"
                echo "Current: $current_dir"
                echo ""
                ;;
        esac
        
        # Collect items in current directory
        NAV_ITEMS="/tmp/build_nav_items_$$.txt"
        > "$NAV_ITEMS"
        
        item_num=1
        
        # Add parent directory option (if not at root)
        if [ "$current_dir" != "/" ]; then
            echo "  0. [..] Go to parent directory"
            echo ""
        fi
        
        # List directories first (both regular and hidden)
        # Use for loop with both * and .* patterns, but exclude . and ..
        for item in "$current_dir"/* "$current_dir"/.*; do
            [ ! -e "$item" ] && continue
            base=$(basename "$item")
            
            # Skip . and ..
            [ "$base" = "." ] && continue
            [ "$base" = ".." ] && continue
            
            # Skip .git directory
            [ "$base" = ".git" ] && continue
            
            if [ -d "$item" ]; then
                # Count files inside for info (including hidden files)
                file_count=$(find "$item" -type f 2>/dev/null | wc -l)
                dir_size=$(du -sh "$item" 2>/dev/null | awk '{print $1}')
                printf "  %2s. [DIR]  %-8s %s/ (%s files)\n" "$item_num" "$dir_size" "$base" "$file_count"
                echo "${item_num}|DIR|${item}" >> "$NAV_ITEMS"
                item_num=$((item_num + 1))
            fi
        done
        
        # List files (both regular and hidden)
        for item in "$current_dir"/* "$current_dir"/.*; do
            [ ! -e "$item" ] && continue
            base=$(basename "$item")
            
            # Skip . and ..
            [ "$base" = "." ] && continue
            [ "$base" = ".." ] && continue
            
            # Skip .git directory
            [ "$base" = ".git" ] && continue
            
            if [ -f "$item" ]; then
                file_size=$(wc -c < "$item" 2>/dev/null || echo 0)
                size_display=$(format_file_size "$file_size")
                
                # Check if this file is in gitignore
                is_gitignored=""
                relative_to_repo="${item#$REPO_DIR/}"
                if [ "$relative_to_repo" = "$item" ]; then
                    is_gitignored="[OUTSIDE REPO]"
                elif command -v git >/dev/null 2>&1 && git rev-parse --git-dir >/dev/null 2>&1; then
                    if git check-ignore -q "$relative_to_repo" 2>/dev/null; then
                        is_gitignored="[GITIGNORED]"
                    fi
                fi
                
                # Check if already in include list
                already_included=""
                if [ -f "$BUILD_INCLUDE_LIST" ] && grep -q "^${relative_to_repo}$" "$BUILD_INCLUDE_LIST" 2>/dev/null; then
                    already_included="[ALREADY INCLUDED]"
                fi
                
                printf "  %2s. [FILE] %8s %s %s %s\n" "$item_num" "$size_display" "$base" "$is_gitignored" "$already_included"
                echo "${item_num}|FILE|${item}" >> "$NAV_ITEMS"
                item_num=$((item_num + 1))
            fi
        done
        
        echo ""
        echo "Current included files:"
        if [ -f "$BUILD_INCLUDE_LIST" ] && [ -s "$BUILD_INCLUDE_LIST" ]; then
            include_count=0
            while IFS= read -r included_file; do
                include_count=$((include_count + 1))
                if [ $include_count -le 5 ]; then
                    echo "  $included_file"
                fi
            done < "$BUILD_INCLUDE_LIST"
            total_included=$(wc -l < "$BUILD_INCLUDE_LIST" 2>/dev/null || echo 0)
            [ "$total_included" -gt 5 ] && echo "  ... and $((total_included - 5)) more files"
        else
            echo "  (none)"
        fi
        
        echo ""
        echo "Commands:"
        echo "  <number> = Enter directory or add file to include list"
        echo "  r <number> = Remove file from include list"
        echo "  c = Clear all included files"
        echo "  g = Go to specific path"
        echo "  b = Back to main menu"
        printf "Choice: "
        read navigation_command
        
        case "$navigation_command" in
            b|B)
                rm -f "$NAV_ITEMS"
                break
                ;;
            c|C)
                if [ -f "$BUILD_INCLUDE_LIST" ]; then
                    > "$BUILD_INCLUDE_LIST"
                    echo "All included files cleared."
                    sleep 1
                fi
                ;;
            g|G)
                printf "Enter path (relative or absolute): "
                read custom_path
                if [ -n "$custom_path" ]; then
                    # Handle relative path
                    case "$custom_path" in
                        /*) ;;
                        *) custom_path="$current_dir/$custom_path" ;;
                    esac
                    if [ -d "$custom_path" ]; then
                        current_dir="$custom_path"
                    else
                        echo "Directory not found: $custom_path"
                        sleep 1
                    fi
                fi
                ;;
            r*)
                remove_number=$(echo "$navigation_command" | sed 's/^r//' | sed 's/^[[:space:]]*//')
                if [ -n "$remove_number" ] && [ "$remove_number" -gt 0 ] 2>/dev/null; then
                    if [ -f "$BUILD_INCLUDE_LIST" ] && [ -s "$BUILD_INCLUDE_LIST" ]; then
                        line_to_remove=$(sed -n "${remove_number}p" "$BUILD_INCLUDE_LIST" 2>/dev/null)
                        if [ -n "$line_to_remove" ]; then
                            grep -v "^${line_to_remove}$" "$BUILD_INCLUDE_LIST" > "${BUILD_INCLUDE_LIST}.tmp"
                            mv "${BUILD_INCLUDE_LIST}.tmp" "$BUILD_INCLUDE_LIST"
                            echo "Removed from include list: $line_to_remove"
                            sleep 1
                        fi
                    else
                        echo "No files in include list."
                        sleep 1
                    fi
                fi
                ;;
            *)
                if echo "$navigation_command" | grep -q '^[0-9]\+$'; then
                    if [ "$navigation_command" = "0" ] && [ "$current_dir" != "/" ]; then
                        # Go to parent directory
                        current_dir=$(dirname "$current_dir")
                    else
                        # Find the selected item
                        selected_line=$(grep "^${navigation_command}|" "$NAV_ITEMS" 2>/dev/null)
                        if [ -n "$selected_line" ]; then
                            item_type=$(echo "$selected_line" | cut -d'|' -f2)
                            item_path=$(echo "$selected_line" | cut -d'|' -f3)
                            
                            if [ "$item_type" = "DIR" ]; then
                                # Navigate into directory
                                current_dir="$item_path"
                            elif [ "$item_type" = "FILE" ]; then
                                # Add file to include list
                                relative_to_repo="${item_path#$REPO_DIR/}"
                                if [ "$relative_to_repo" = "$item_path" ]; then
                                    echo "Warning: File is outside repository root. Using absolute path."
                                    relative_to_repo="$item_path"
                                fi
                                
                                # Check if already in list
                                if [ -f "$BUILD_INCLUDE_LIST" ] && grep -q "^${relative_to_repo}$" "$BUILD_INCLUDE_LIST" 2>/dev/null; then
                                    echo "File already in include list: $relative_to_repo"
                                else
                                    echo "$relative_to_repo" >> "$BUILD_INCLUDE_LIST"
                                    echo "Added to include list: $relative_to_repo"
                                    
                                    # Show gitignore status
                                    if command -v git >/dev/null 2>&1 && git rev-parse --git-dir >/dev/null 2>&1; then
                                        if git check-ignore -q "$relative_to_repo" 2>/dev/null; then
                                            echo "  Note: This file IS in .gitignore (will be force-included)"
                                        else
                                            echo "  Note: This file is tracked by git"
                                        fi
                                    fi
                                fi
                                sleep 1
                            fi
                        fi
                    fi
                fi
                ;;
        esac
    done
}

# Interactive configuration interface - compact, full-featured
build_config_interface() {
    echo ""
    echo "========================================="
    echo "  BUILD CONFIGURATION"
    echo "========================================="
    echo ""
    echo "Select files and directories to EXCLUDE from the build"
    echo "or INCLUDE files from filesystem (including .gitignore'd files)"
    echo ""
    
    if ! command -v git >/dev/null 2>&1 || ! git rev-parse --git-dir >/dev/null 2>&1; then
        echo "Error: Not in a git repository"
        return 1
    fi
    
    EXCLUDE_LIST="/tmp/build_exclude_$$.txt"
    EXCLUDE_DIRS_LIST="/tmp/build_exclude_dirs_$$.txt"
    > "$EXCLUDE_LIST"
    > "$EXCLUDE_DIRS_LIST"
    > "$BUILD_INCLUDE_LIST"
    
    BUILD_FILES_LIST="/tmp/build_files_$$.txt"
    BUILD_DIRS_LIST="/tmp/build_dirs_$$.txt"
    > "$BUILD_FILES_LIST"
    > "$BUILD_DIRS_LIST"
    
    SELECTED_COMMIT=""
    SELECTED_COMMIT_MSG=""
    
    COMMIT_CACHE="/tmp/build_commits_cache_$$.txt"
    MONTH_CACHE="/tmp/build_months_cache_$$.txt"
    VERSION_METRICS_FILE="/tmp/build_version_metrics_$$.txt"   # NEW: store version metric info
    
    echo "Loading files..."
    
    load_files_from_commit() {
        commit="$1"
        > "$BUILD_FILES_LIST"
        > "$BUILD_DIRS_LIST"
        
        if [ -z "$commit" ]; then
            # Current working tree
            git ls-files -z 2>/dev/null | xargs -0 -I{} sh -c '
                if [ -f "$1" ]; then
                    size=$(wc -c < "$1" 2>/dev/null || echo 0)
                else
                    size=0
                fi
                case "$1" in
                    *.js|*.sh|*.py|*.rb|*.php|*.ts|*.jsx|*.tsx|*.css|*.html|*.json|*.xml|*.yml|*.yaml|*.md|*.txt|*.conf|*.cfg|*.ini)
                        printf "%s|%s|C\n" "$size" "$1" ;;
                    *)
                        printf "%s|%s|D\n" "$size" "$1" ;;
                esac
            ' _ {} 2>/dev/null | sort -t'|' -k1 -n -r > "$BUILD_FILES_LIST"
            
            TEMP_DIRS="/tmp/build_dirs_temp_$$.txt"
            > "$TEMP_DIRS"
            while IFS='|' read -r size filename filetype; do
                [ -z "$filename" ] && continue
                dirname "$filename" 2>/dev/null
            done < "$BUILD_FILES_LIST" | sort -u > "$TEMP_DIRS"
            
            top_level_dirs=0
            while IFS= read -r dir; do
                [ -z "$dir" ] && continue
                [ "$dir" = "." ] && continue
                case "$dir" in
                    */*) ;;
                    *) top_level_dirs=$((top_level_dirs + 1)) ;;
                esac
            done < "$TEMP_DIRS"
            
            while IFS= read -r dir; do
                [ -z "$dir" ] && continue
                [ "$dir" = "." ] && continue
                if [ "$top_level_dirs" -eq 1 ]; then
                    case "$dir" in
                        */*) ;;
                        *) continue ;;
                    esac
                fi
                dir_info=$(grep "|${dir}/" "$BUILD_FILES_LIST" 2>/dev/null | awk -F'|' '{sum+=$1; count++} END {printf "%d|%d", sum+0, count+0}')
                dir_size=$(echo "$dir_info" | cut -d'|' -f1)
                file_count=$(echo "$dir_info" | cut -d'|' -f2)
                echo "${dir_size}|${dir}|${file_count}" >> "$BUILD_DIRS_LIST"
            done < "$TEMP_DIRS"
            
            if [ -s "$BUILD_DIRS_LIST" ]; then
                sort -t'|' -k1 -n -r "$BUILD_DIRS_LIST" > "${BUILD_DIRS_LIST}.sorted"
                mv "${BUILD_DIRS_LIST}.sorted" "$BUILD_DIRS_LIST"
            fi
            rm -f "$TEMP_DIRS"
        else
            TEMP_FILES="/tmp/build_files_temp_$$.txt"
            > "$TEMP_FILES"
            git ls-tree -r "$commit" 2>/dev/null | while read -r mode type hash filename; do
                [ "$type" != "blob" ] && continue
                [ -z "$filename" ] && continue
                size=$(git cat-file -s "$hash" 2>/dev/null || echo 0)
                case "$size" in
                    ''|*[!0-9]*) size=0 ;;
                esac
                case "$filename" in
                    *.js|*.sh|*.py|*.rb|*.php|*.ts|*.jsx|*.tsx|*.css|*.html|*.json|*.xml|*.yml|*.yaml|*.md|*.txt|*.conf|*.cfg|*.ini)
                        file_type="C" ;;
                    *)
                        file_type="D" ;;
                esac
                echo "${size}|${filename}|${file_type}" >> "$TEMP_FILES"
            done
            if [ -s "$TEMP_FILES" ]; then
                sort -t'|' -k1 -n -r "$TEMP_FILES" > "$BUILD_FILES_LIST"
            else
                > "$BUILD_FILES_LIST"
            fi
            rm -f "$TEMP_FILES"
            
            TEMP_DIRS="/tmp/build_dirs_temp_$$.txt"
            > "$TEMP_DIRS"
            while IFS='|' read -r size filename filetype; do
                [ -z "$filename" ] && continue
                dirname "$filename" 2>/dev/null
            done < "$BUILD_FILES_LIST" | sort -u > "$TEMP_DIRS"
            
            top_level_dirs=0
            while IFS= read -r dir; do
                [ -z "$dir" ] && continue
                [ "$dir" = "." ] && continue
                case "$dir" in
                    */*) ;;
                    *) top_level_dirs=$((top_level_dirs + 1)) ;;
                esac
            done < "$TEMP_DIRS"
            
            while IFS= read -r dir; do
                [ -z "$dir" ] && continue
                [ "$dir" = "." ] && continue
                if [ "$top_level_dirs" -eq 1 ]; then
                    case "$dir" in
                        */*) ;;
                        *) continue ;;
                    esac
                fi
                dir_info=$(grep "|${dir}/" "$BUILD_FILES_LIST" 2>/dev/null | awk -F'|' '{sum+=$1; count++} END {printf "%d|%d", sum+0, count+0}')
                dir_size=$(echo "$dir_info" | cut -d'|' -f1)
                file_count=$(echo "$dir_info" | cut -d'|' -f2)
                echo "${dir_size}|${dir}|${file_count}" >> "$BUILD_DIRS_LIST"
            done < "$TEMP_DIRS"
            
            if [ -s "$BUILD_DIRS_LIST" ]; then
                sort -t'|' -k1 -n -r "$BUILD_DIRS_LIST" > "${BUILD_DIRS_LIST}.sorted"
                mv "${BUILD_DIRS_LIST}.sorted" "$BUILD_DIRS_LIST"
            fi
            rm -f "$TEMP_DIRS"
        fi
    }
    
    load_files_from_commit ""
    
    build_month_cache() {
        > "$MONTH_CACHE"
        if [ -f "$COMMIT_CACHE" ]; then
            while IFS='|' read -r csize hash date msg is_version; do
                [ -z "$hash" ] && continue
                year_month=$(echo "$date" | cut -d'-' -f1-2)
                echo "$year_month" >> "/tmp/build_months_raw_$$.txt"
            done < "$COMMIT_CACHE"
            sort -ru "/tmp/build_months_raw_$$.txt" | while IFS= read -r ym; do
                year=$(echo "$ym" | cut -d'-' -f1)
                month=$(echo "$ym" | cut -d'-' -f2)
                case "$month" in
                    01) month_name="January" ;; 02) month_name="February" ;;
                    03) month_name="March" ;; 04) month_name="April" ;;
                    05) month_name="May" ;; 06) month_name="June" ;;
                    07) month_name="July" ;; 08) month_name="August" ;;
                    09) month_name="September" ;; 10) month_name="October" ;;
                    11) month_name="November" ;; 12) month_name="December" ;;
                    *) month_name="Unknown" ;;
                esac
                commit_count=$(grep "^[^|]*|[^|]*|${ym}-" "$COMMIT_CACHE" | wc -l)
                echo "${ym}|${year}|${month_name}|${commit_count}" >> "$MONTH_CACHE"
            done
            rm -f "/tmp/build_months_raw_$$.txt"
        fi
    }
    
    # =========================================================================
    # SMART VERSION METRICS: Determines what to count based on version level
    # =========================================================================
    # Version level detection:
    #   - 3-part version (x.y.z) with z > 0 or 0 → PATCH level → count "micro-patches"
    #   - 2-part version (x.y) or 3-part with z=0 → MINOR level → count "patches"
    #   - 1-part version or 2-part with y=0 → MAJOR level → count "minors"
    # =========================================================================
    
    # Helper: determine the "level" of a version string
    # Returns: patch, minor, or major
    get_version_level() {
        version_str="$1"
        # Count dots
        dot_count=$(echo "$version_str" | tr -cd '.' | wc -c)
        
        if [ "$dot_count" -ge 2 ]; then
            # Three-part version: x.y.z
            major=$(echo "$version_str" | cut -d. -f1)
            minor=$(echo "$version_str" | cut -d. -f2)
            patch=$(echo "$version_str" | cut -d. -f3 | sed 's/-.*//')
            # If patch is 0, treat as minor level (x.y.0 means it's a minor release)
            if [ "$patch" = "0" ] || [ -z "$patch" ]; then
                echo "minor"
            else
                echo "patch"
            fi
        elif [ "$dot_count" -ge 1 ]; then
            # Two-part version: x.y
            minor_part=$(echo "$version_str" | cut -d. -f2 | sed 's/-.*//')
            if [ "$minor_part" = "0" ] || [ -z "$minor_part" ]; then
                echo "major"
            else
                echo "minor"
            fi
        else
            echo "major"
        fi
    }
    
    # Helper: get parent version prefix for counting sub-versions
    # For patch "1.2.3" → parent prefix "1.2." (count patches: 1.2.0, 1.2.1, etc.)
    # For minor "1.2.0" or "1.2" → parent prefix "1." (count minors: 1.0, 1.1, etc.)
    # For major "1.0.0" or "1.0" or "1" → no prefix (count all majors)
    get_parent_prefix() {
        version_str="$1"
        level="$2"
        case "$level" in
            "patch")
                # Strip patch part, keep "major.minor."
                echo "$version_str" | sed 's/\.[0-9]*$//'
                ;;
            "minor")
                # Strip minor and patch, keep "major."
                echo "$version_str" | cut -d. -f1
                ;;
            "major")
                echo ""
                ;;
        esac
    }
    
    # Count sub-versions (patches for minors, minors for majors, micro-patches for patches)
    # between two version tags within the same parent scope
    count_sub_versions_between() {
        from_tag="$1"
        to_tag="$2"
        level="$3"
        
        case "$level" in
            "patch")
                # Count commits between patches (micro-patches)
                git rev-list --count "${from_tag}..${to_tag}" 2>/dev/null || echo "0"
                ;;
            "minor")
                # Count patch-level version tags between two minors
                parent_prefix=$(get_parent_prefix "$from_tag" "minor")
                # Count version tags that start with parent_prefix and are between from_tag and to_tag
                count=0
                all_version_tags=$(git tag --sort=creatordate 2>/dev/null | grep -E '^[0-9]+\.[0-9]+(\.[0-9]+)?$')
                started=false
                for tag in $all_version_tags; do
                    if [ "$tag" = "$from_tag" ]; then
                        started=true
                        continue
                    fi
                    if [ "$tag" = "$to_tag" ]; then
                        break
                    fi
                    if [ "$started" = true ]; then
                        # Only count if it's a patch within the same minor family
                        tag_prefix=$(echo "$tag" | sed 's/\.[0-9]*$//')
                        if [ "$tag_prefix" = "$parent_prefix" ]; then
                            count=$((count + 1))
                        fi
                    fi
                done
                echo "$count"
                ;;
            "major")
                # Count minor-level version tags between two majors
                from_major=$(echo "$from_tag" | cut -d. -f1)
                to_major=$(echo "$to_tag" | cut -d. -f1)
                count=0
                all_version_tags=$(git tag --sort=creatordate 2>/dev/null | grep -E '^[0-9]+\.[0-9]+(\.[0-9]+)?$')
                started=false
                for tag in $all_version_tags; do
                    if [ "$tag" = "$from_tag" ]; then
                        started=true
                        continue
                    fi
                    if [ "$tag" = "$to_tag" ]; then
                        break
                    fi
                    if [ "$started" = true ]; then
                        tag_major=$(echo "$tag" | cut -d. -f1)
                        tag_level=$(get_version_level "$tag")
                        # Only count if it's a minor release (not patch) within the same major family
                        if [ "$tag_major" = "$from_major" ] && [ "$tag_level" = "minor" ]; then
                            count=$((count + 1))
                        fi
                    fi
                done
                echo "$count"
                ;;
            *)
                echo "0"
                ;;
        esac
    }
    
    build_version_metrics() {
        > "$VERSION_METRICS_FILE"
        # Extract version tags (lines ending with "|V") and sort by date ascending
        grep '|V$' "$COMMIT_CACHE" | sort -t'|' -k3 > "/tmp/build_version_tags_$$.txt"
        
        prev_hash=""
        prev_date=""
        prev_version=""
        while IFS='|' read -r csize hash date msg is_version; do
            if [ -n "$prev_hash" ]; then
                # compute days between prev_date and current date
                prev_epoch=$(date -d "$prev_date" +%s 2>/dev/null || echo 0)
                curr_epoch=$(date -d "$date" +%s 2>/dev/null || echo 0)
                if [ "$prev_epoch" -gt 0 ] && [ "$curr_epoch" -gt 0 ]; then
                    days=$(( (curr_epoch - prev_epoch) / 86400 ))
                    [ "$days" -lt 0 ] && days=0
                else
                    days="?"
                fi
                
                # Determine the level of the current version
                level=$(get_version_level "$prev_version")
                
                # Count sub-versions based on level
                case "$level" in
                    "patch")
                        # Count commits (micro-patches) between patches
                        sub_count=$(git rev-list --count "${prev_hash}..${hash}" 2>/dev/null || echo "0")
                        label="micro-patches"
                        ;;
                    "minor")
                        # Count patch versions between minors
                        sub_count=$(count_sub_versions_between "$prev_version" "$msg" "minor")
                        label="patches"
                        ;;
                    "major")
                        # Count minor versions between majors
                        sub_count=$(count_sub_versions_between "$prev_version" "$msg" "major")
                        label="minors"
                        ;;
                esac
                
                # NEW: count total lines of code added between the two version commits
                lines_added=0
                if [ -n "$prev_hash" ] && [ -n "$hash" ]; then
                    lines_added=$(git diff --numstat "${prev_hash}..${hash}" 2>/dev/null | awk '$1 ~ /^[0-9]+$/ {sum+=$1} END {print sum+0}')
                    [ -z "$lines_added" ] && lines_added=0
                fi
                
                echo "${prev_hash}|${days}|${sub_count}|${label}|${lines_added}" >> "$VERSION_METRICS_FILE"
            fi
            prev_hash="$hash"
            prev_date="$date"
            prev_version="$msg"
        done < "/tmp/build_version_tags_$$.txt"
        
        # handle the last (most recent) version tag
        if [ -n "$prev_hash" ]; then
            prev_epoch=$(date -d "$prev_date" +%s 2>/dev/null || echo 0)
            now_epoch=$(date +%s)
            if [ "$prev_epoch" -gt 0 ]; then
                days=$(( (now_epoch - prev_epoch) / 86400 ))
                [ "$days" -lt 0 ] && days=0
            else
                days="?"
            fi
            
            level=$(get_version_level "$prev_version")
            
            case "$level" in
                "patch")
                    sub_count=$(git rev-list --count "${prev_hash}..HEAD" 2>/dev/null || echo "0")
                    label="micro-patches"
                    ;;
                "minor")
                    # Count patches from the last minor to HEAD
                    parent_prefix=$(get_parent_prefix "$prev_version" "minor")
                    sub_count=0
                    all_version_tags=$(git tag --sort=creatordate 2>/dev/null | grep -E '^[0-9]+\.[0-9]+(\.[0-9]+)?$')
                    started=false
                    for tag in $all_version_tags; do
                        if [ "$tag" = "$prev_version" ]; then
                            started=true
                            continue
                        fi
                        if [ "$started" = true ]; then
                            tag_prefix=$(echo "$tag" | sed 's/\.[0-9]*$//')
                            if [ "$tag_prefix" = "$parent_prefix" ]; then
                                sub_count=$((sub_count + 1))
                            fi
                        fi
                    done
                    label="patches"
                    ;;
                "major")
                    from_major=$(echo "$prev_version" | cut -d. -f1)
                    sub_count=0
                    all_version_tags=$(git tag --sort=creatordate 2>/dev/null | grep -E '^[0-9]+\.[0-9]+(\.[0-9]+)?$')
                    started=false
                    for tag in $all_version_tags; do
                        if [ "$tag" = "$prev_version" ]; then
                            started=true
                            continue
                        fi
                        if [ "$started" = true ]; then
                            tag_major=$(echo "$tag" | cut -d. -f1)
                            tag_level=$(get_version_level "$tag")
                            if [ "$tag_major" = "$from_major" ] && [ "$tag_level" = "minor" ]; then
                                sub_count=$((sub_count + 1))
                            fi
                        fi
                    done
                    label="minors"
                    ;;
            esac
            
            # NEW: count total lines of code added between the last version and HEAD
            lines_added=0
            if [ -n "$prev_hash" ]; then
                lines_added=$(git diff --numstat "${prev_hash}..HEAD" 2>/dev/null | awk '$1 ~ /^[0-9]+$/ {sum+=$1} END {print sum+0}')
                [ -z "$lines_added" ] && lines_added=0
            fi
            
            echo "${prev_hash}|${days}|${sub_count}|${label}|${lines_added}" >> "$VERSION_METRICS_FILE"
        fi
        
        rm -f "/tmp/build_version_tags_$$.txt"
    }
    
    # Main loop
    while true; do
        clear
        stats=$(calculate_build_stats)
        build_size=$(echo "$stats" | cut -d'|' -f1)
        build_file_count=$(echo "$stats" | cut -d'|' -f2)
        excl_files=$(wc -l < "$EXCLUDE_LIST" 2>/dev/null || echo 0)
        excl_dirs=$(wc -l < "$EXCLUDE_DIRS_LIST" 2>/dev/null || echo 0)
        incl_files=$(wc -l < "$BUILD_INCLUDE_LIST" 2>/dev/null || echo 0)
        
        echo "=== BUILD CONFIGURATION ==="
        if [ -z "$SELECTED_COMMIT" ]; then
            echo "Source: HEAD (current working tree)"
        else
            short_hash=$(echo "$SELECTED_COMMIT" | cut -c1-7)
            shortened_msg=$(echo "$SELECTED_COMMIT_MSG" | cut -c1-30)
            echo "Source: ${short_hash} ${shortened_msg}"
        fi
        
        if [ "$BUILD_TAR" = true ]; then
            out_display="Tar.gz"
        else
            out_display="Directory"
        fi
        
        size_display=$(format_file_size "$build_size")
        echo "Output: ${out_display} | Size: ${size_display} | Files: ${build_file_count} | Excl: ${excl_files}f/${excl_dirs}d | InclFS: ${incl_files}"
        
        if [ -s "$EXCLUDE_DIRS_LIST" ] || [ -s "$EXCLUDE_LIST" ]; then
            echo "Excluded:"
            if [ -s "$EXCLUDE_DIRS_LIST" ]; then
                count=0
                while IFS= read -r dir; do
                    [ -z "$dir" ] && continue
                    count=$((count + 1))
                    if [ $count -le 2 ]; then
                        echo "  dir: ${dir}"
                    fi
                done < "$EXCLUDE_DIRS_LIST"
                total_dirs=$(wc -l < "$EXCLUDE_DIRS_LIST" 2>/dev/null || echo 0)
                [ "$total_dirs" -gt 2 ] && echo "  ... and $((total_dirs - 2)) more dirs"
            fi
            if [ -s "$EXCLUDE_LIST" ]; then
                count=0
                while IFS= read -r file; do
                    [ -z "$file" ] && continue
                    count=$((count + 1))
                    if [ $count -le 2 ]; then
                        echo "  file: ${file}"
                    fi
                done < "$EXCLUDE_LIST"
                total_files=$(wc -l < "$EXCLUDE_LIST" 2>/dev/null || echo 0)
                [ "$total_files" -gt 2 ] && echo "  ... and $((total_files - 2)) more files"
            fi
        else
            echo "No files or directories excluded"
        fi
        
        if [ -s "$BUILD_INCLUDE_LIST" ]; then
            echo "Included from filesystem:"
            count=0
            while IFS= read -r file; do
                count=$((count + 1))
                if [ $count -le 3 ]; then
                    echo "  + ${file}"
                fi
            done < "$BUILD_INCLUDE_LIST"
            [ "$incl_files" -gt 3 ] && echo "  ... and $((incl_files - 3)) more files"
        fi
        
        echo "---"
        echo "Actions:"
        echo "1. Exclude directories"
        echo "2. Exclude files"
        echo "3. Search and exclude"
        echo "4. Remove files from exclusion"
        echo "5. Remove directories from exclusion"
        echo "6. Clear all exclusions"
        echo "7. Change source commit"
        echo "8. Toggle output format (${out_display})"
        echo "9. Navigate filesystem to INCLUDE files"
        echo "---"
        echo "s. Save config | l. Load config | d. Delete config"
        echo "0. Done | q. Quit"
        printf "Choice: "
        read action
        
        case "$action" in
            1)
                # Exclude directories (paginated, with parent detection)
                current_page=1
                ITEMS_PER_PAGE=5
                while true; do
                    AVAILABLE_DIRS="/tmp/build_available_dirs_$$.txt"
                    > "$AVAILABLE_DIRS"
                    EXCLUDED_FILES_SET="/tmp/build_excluded_files_set_$$.txt"
                    > "$EXCLUDED_FILES_SET"
                    if [ -s "$EXCLUDE_LIST" ]; then
                        while IFS= read -r f; do
                            echo "$f" >> "$EXCLUDED_FILES_SET"
                        done < "$EXCLUDE_LIST"
                    fi
                    if [ -s "$EXCLUDE_DIRS_LIST" ]; then
                        while IFS='|' read -r fsize fname ftype; do
                            while IFS= read -r excluded_dir; do
                                case "$fname" in
                                    ${excluded_dir}/*|${excluded_dir})
                                        echo "$fname" >> "$EXCLUDED_FILES_SET" ; break ;;
                                esac
                            done < "$EXCLUDE_DIRS_LIST"
                        done < "$BUILD_FILES_LIST"
                    fi
                    if [ -s "$EXCLUDED_FILES_SET" ]; then
                        sort -u "$EXCLUDED_FILES_SET" > "${EXCLUDED_FILES_SET}.sorted"
                        mv "${EXCLUDED_FILES_SET}.sorted" "$EXCLUDED_FILES_SET"
                    fi
                    
                    while IFS='|' read -r dir_size dir_name file_count; do
                        [ -z "$dir_name" ] && continue
                        if grep -q "^${dir_name}$" "$EXCLUDE_DIRS_LIST" 2>/dev/null; then continue; fi
                        parent_excluded=false
                        if [ -s "$EXCLUDE_DIRS_LIST" ]; then
                            while IFS= read -r excluded_dir; do
                                case "$dir_name" in
                                    ${excluded_dir}/*)
                                        parent_excluded=true; break ;;
                                esac
                            done < "$EXCLUDE_DIRS_LIST"
                        fi
                        [ "$parent_excluded" = true ] && continue
                        actual_size=0; actual_count=0
                        while IFS='|' read -r fsize fname ftype; do
                            case "$fname" in
                                ${dir_name}/*|${dir_name})
                                    if ! grep -q "^${fname}$" "$EXCLUDED_FILES_SET" 2>/dev/null; then
                                        actual_size=$((actual_size + fsize))
                                        actual_count=$((actual_count + 1))
                                    fi ;;
                            esac
                        done < "$BUILD_FILES_LIST"
                        [ "$actual_count" -gt 0 ] && echo "${actual_size}|${dir_name}|${actual_count}" >> "$AVAILABLE_DIRS"
                    done < "$BUILD_DIRS_LIST"
                    
                    if [ -s "$AVAILABLE_DIRS" ]; then
                        sort -t'|' -k1 -n -r "$AVAILABLE_DIRS" > "${AVAILABLE_DIRS}.sorted"
                        mv "${AVAILABLE_DIRS}.sorted" "$AVAILABLE_DIRS"
                    fi
                    total_items=$(wc -l < "$AVAILABLE_DIRS")
                    [ "$total_items" -eq 0 ] && echo "" && echo "  All directories already excluded!" && sleep 1 && break
                    total_pages=$(( (total_items + ITEMS_PER_PAGE - 1) / ITEMS_PER_PAGE ))
                    [ "$current_page" -gt "$total_pages" ] && current_page="$total_pages"
                    [ "$current_page" -lt 1 ] && current_page=1
                    start_line=$(( (current_page - 1) * ITEMS_PER_PAGE + 1 ))
                    end_line=$(( current_page * ITEMS_PER_PAGE ))
                    clear
                    echo "=== Select Directories to Exclude (${current_page}/${total_pages}) ==="
                    line_num=0; counter=1
                    while IFS='|' read -r dir_size dir_name file_count; do
                        line_num=$((line_num + 1))
                        [ "$line_num" -lt "$start_line" ] && continue
                        [ "$line_num" -gt "$end_line" ] && break
                        [ -z "$dir_name" ] && continue
                        size_display=$(format_file_size "$dir_size")
                        printf "  %2s. %8s  %s (%s files)\n" "$counter" "$size_display" "$dir_name" "$file_count"
                        counter=$((counter + 1))
                    done < "$AVAILABLE_DIRS"
                    echo ""
                    echo "n=next p=previous b=back"
                    printf "> "
                    read cmd
                    case "$cmd" in
                        n|N) [ "$current_page" -lt "$total_pages" ] && current_page=$((current_page + 1)) ;;
                        p|P) [ "$current_page" -gt 1 ] && current_page=$((current_page - 1)) ;;
                        b|B) break ;;
                        *)
                            if echo "$cmd" | grep -q '^[0-9]\+$'; then
                                line_num=0; counter=1; selected_dir=""
                                while IFS='|' read -r dir_size dir_name file_count; do
                                    line_num=$((line_num + 1))
                                    [ "$line_num" -lt "$start_line" ] && continue
                                    [ "$line_num" -gt "$end_line" ] && break
                                    if [ "$counter" = "$cmd" ]; then selected_dir="$dir_name"; break; fi
                                    counter=$((counter + 1))
                                done < "$AVAILABLE_DIRS"
                                if [ -n "$selected_dir" ]; then
                                    echo "$selected_dir" >> "$EXCLUDE_DIRS_LIST"
                                    # Remove any subdirectories already in list
                                    if [ -s "$EXCLUDE_DIRS_LIST" ]; then
                                        TEMP_EXCLUDE_DIRS="/tmp/build_temp_exclude_dirs_$$.txt"
                                        > "$TEMP_EXCLUDE_DIRS"
                                        while IFS= read -r existing_dir; do
                                            case "$existing_dir" in
                                                ${selected_dir}/*) ;;
                                                *) echo "$existing_dir" >> "$TEMP_EXCLUDE_DIRS" ;;
                                            esac
                                        done < "$EXCLUDE_DIRS_LIST"
                                        mv "$TEMP_EXCLUDE_DIRS" "$EXCLUDE_DIRS_LIST"
                                    fi
                                    # Remove all files under that directory from file exclusions
                                    if [ -s "$EXCLUDE_LIST" ]; then
                                        TEMP_EXCLUDE_FILES="/tmp/build_temp_exclude_files_$$.txt"
                                        > "$TEMP_EXCLUDE_FILES"
                                        while IFS= read -r existing_file; do
                                            case "$existing_file" in
                                                ${selected_dir}/*|${selected_dir}) ;;
                                                *) echo "$existing_file" >> "$TEMP_EXCLUDE_FILES" ;;
                                            esac
                                        done < "$EXCLUDE_LIST"
                                        mv "$TEMP_EXCLUDE_FILES" "$EXCLUDE_LIST"
                                    fi
                                    echo ""; echo "  Excluded directory: $selected_dir"; sleep 0.5
                                fi
                            fi ;;
                    esac
                done
                rm -f "$AVAILABLE_DIRS" "$EXCLUDED_FILES_SET"
                ;;
            2)
                # Exclude files (paginated)
                current_page=1
                ITEMS_PER_PAGE=5
                while true; do
                    AVAILABLE_LIST="/tmp/build_available_$$.txt"
                    > "$AVAILABLE_LIST"
                    EXCLUDED_FILES_SET="/tmp/build_excluded_files_set_$$.txt"
                    > "$EXCLUDED_FILES_SET"
                    if [ -s "$EXCLUDE_LIST" ]; then
                        while IFS= read -r f; do echo "$f" >> "$EXCLUDED_FILES_SET"; done < "$EXCLUDE_LIST"
                    fi
                    if [ -s "$EXCLUDE_DIRS_LIST" ]; then
                        while IFS='|' read -r fsize fname ftype; do
                            while IFS= read -r excluded_dir; do
                                case "$fname" in
                                    ${excluded_dir}/*|${excluded_dir})
                                        echo "$fname" >> "$EXCLUDED_FILES_SET"; break ;;
                                esac
                            done < "$EXCLUDE_DIRS_LIST"
                        done < "$BUILD_FILES_LIST"
                    fi
                    if [ -s "$EXCLUDED_FILES_SET" ]; then
                        sort -u "$EXCLUDED_FILES_SET" > "${EXCLUDED_FILES_SET}.sorted"
                        mv "${EXCLUDED_FILES_SET}.sorted" "$EXCLUDED_FILES_SET"
                    fi
                    
                    while IFS='|' read -r size_bytes filename file_type; do
                        [ -z "$filename" ] && continue
                        if grep -q "^${filename}$" "$EXCLUDE_LIST" 2>/dev/null; then continue; fi
                        in_excluded_dir=false
                        if [ -s "$EXCLUDE_DIRS_LIST" ]; then
                            while IFS= read -r excluded_dir; do
                                case "$filename" in
                                    ${excluded_dir}/*|${excluded_dir})
                                        in_excluded_dir=true; break ;;
                                esac
                            done < "$EXCLUDE_DIRS_LIST"
                        fi
                        [ "$in_excluded_dir" = false ] && echo "${size_bytes}|${filename}|NORMAL" >> "$AVAILABLE_LIST"
                    done < "$BUILD_FILES_LIST"
                    
                    total_items=$(wc -l < "$AVAILABLE_LIST")
                    [ "$total_items" -eq 0 ] && echo "" && echo "  All files already excluded!" && sleep 1 && break
                    total_pages=$(( (total_items + ITEMS_PER_PAGE - 1) / ITEMS_PER_PAGE ))
                    [ "$current_page" -gt "$total_pages" ] && current_page="$total_pages"
                    start_line=$(( (current_page - 1) * ITEMS_PER_PAGE + 1 ))
                    end_line=$(( current_page * ITEMS_PER_PAGE ))
                    clear
                    echo "=== Select Files to Exclude (${current_page}/${total_pages}) ==="
                    line_num=0; counter=1
                    while IFS='|' read -r size_bytes filename status; do
                        line_num=$((line_num + 1))
                        [ "$line_num" -lt "$start_line" ] && continue
                        [ "$line_num" -gt "$end_line" ] && break
                        [ -z "$filename" ] && continue
                        size_display=$(format_file_size "$size_bytes")
                        printf "  %2s. %8s  %s\n" "$counter" "$size_display" "$filename"
                        counter=$((counter + 1))
                    done < "$AVAILABLE_LIST"
                    echo ""; echo "n=next p=previous b=back"
                    printf "> "; read cmd
                    case "$cmd" in
                        n|N) [ "$current_page" -lt "$total_pages" ] && current_page=$((current_page + 1)) ;;
                        p|P) [ "$current_page" -gt 1 ] && current_page=$((current_page - 1)) ;;
                        b|B) break ;;
                        *)
                            if echo "$cmd" | grep -q '^[0-9]\+$'; then
                                line_num=0; counter=1; selected_file=""
                                while IFS='|' read -r size_bytes filename status; do
                                    line_num=$((line_num + 1))
                                    [ "$line_num" -lt "$start_line" ] && continue
                                    [ "$line_num" -gt "$end_line" ] && break
                                    if [ "$counter" = "$cmd" ]; then selected_file="$filename"; break; fi
                                    counter=$((counter + 1))
                                done < "$AVAILABLE_LIST"
                                if [ -n "$selected_file" ]; then
                                    echo "$selected_file" >> "$EXCLUDE_LIST"
                                    echo ""; echo "  Excluded: $selected_file"; sleep 0.5
                                fi
                            fi ;;
                    esac
                done
                rm -f "$AVAILABLE_LIST" "$EXCLUDED_FILES_SET"
                ;;
            3)
                clear
                echo "=== Search Files to Exclude ==="
                printf "Enter search term (or empty to cancel): "; read search_term
                if [ -n "$search_term" ]; then
                    SEARCH_RESULTS="/tmp/build_search_$$.txt"
                    > "$SEARCH_RESULTS"
                    while IFS='|' read -r size_bytes filename file_type; do
                        case "$filename" in
                            *"$search_term"*)
                                if ! grep -q "^${filename}$" "$EXCLUDE_LIST" 2>/dev/null; then
                                    echo "${size_bytes}|${filename}" >> "$SEARCH_RESULTS"
                                fi ;;
                        esac
                    done < "$BUILD_FILES_LIST"
                    result_count=$(wc -l < "$SEARCH_RESULTS")
                    if [ "$result_count" -eq 0 ]; then
                        echo ""; echo "  No matching files found."; sleep 1
                    else
                        echo ""; echo "  Found $result_count matching files:"
                        counter=1
                        while IFS='|' read -r size_bytes filename; do
                            size_display=$(format_file_size "$size_bytes")
                            printf "  %2s. %8s  %s\n" "$counter" "$size_display" "$filename"
                            counter=$((counter + 1))
                        done < "$SEARCH_RESULTS"
                        echo ""; echo "Enter number to exclude | a=exclude all | b=back"
                        printf "> "; read search_cmd
                        case "$search_cmd" in
                            a|A)
                                while IFS='|' read -r size_bytes filename; do
                                    echo "$filename" >> "$EXCLUDE_LIST"
                                done < "$SEARCH_RESULTS"
                                echo "  All matching files excluded!"; sleep 1 ;;
                            b|B) ;;
                            *)
                                if echo "$search_cmd" | grep -q '^[0-9]\+$'; then
                                    counter=1
                                    while IFS='|' read -r size_bytes filename; do
                                        if [ "$counter" = "$search_cmd" ]; then
                                            echo "$filename" >> "$EXCLUDE_LIST"
                                            echo "  Excluded: $filename"; sleep 0.5; break
                                        fi
                                        counter=$((counter + 1))
                                    done < "$SEARCH_RESULTS"
                                fi ;;
                        esac
                    fi
                    rm -f "$SEARCH_RESULTS"
                fi
                ;;
            4)
                if [ ! -s "$EXCLUDE_LIST" ]; then
                    echo ""; echo "  No files in exclusion list."; sleep 1
                else
                    clear
                    echo "=== Remove Files from Exclusion ==="
                    counter=1
                    > "/tmp/build_remove_$$.txt"
                    while IFS= read -r file; do
                        printf "  %2s. %s\n" "$counter" "$file"
                        echo "${counter}|${file}" >> "/tmp/build_remove_$$.txt"
                        counter=$((counter + 1))
                    done < "$EXCLUDE_LIST"
                    echo ""; echo "Enter number | a=remove all | b=back"
                    printf "> "; read remove_cmd
                    case "$remove_cmd" in
                        a|A) > "$EXCLUDE_LIST"; echo "  All file exclusions removed!"; sleep 1 ;;
                        b|B) ;;
                        *)
                            if echo "$remove_cmd" | grep -q '^[0-9]\+$'; then
                                file_to_remove=$(grep "^${remove_cmd}|" "/tmp/build_remove_$$.txt" | cut -d'|' -f2)
                                if [ -n "$file_to_remove" ]; then
                                    grep -v "^${file_to_remove}$" "$EXCLUDE_LIST" > "${EXCLUDE_LIST}.tmp"
                                    mv "${EXCLUDE_LIST}.tmp" "$EXCLUDE_LIST"
                                    echo "  Removed: $file_to_remove"; sleep 0.5
                                fi
                            fi ;;
                    esac
                    rm -f "/tmp/build_remove_$$.txt"
                fi
                ;;
            5)
                if [ ! -s "$EXCLUDE_DIRS_LIST" ]; then
                    echo ""; echo "  No directories in exclusion list."; sleep 1
                else
                    clear
                    echo "=== Remove Directories from Exclusion ==="
                    counter=1
                    > "/tmp/build_remove_dirs_$$.txt"
                    while IFS= read -r dir; do
                        printf "  %2s. %s\n" "$counter" "$dir"
                        echo "${counter}|${dir}" >> "/tmp/build_remove_dirs_$$.txt"
                        counter=$((counter + 1))
                    done < "$EXCLUDE_DIRS_LIST"
                    echo ""; echo "NOTE: Also removes files under that directory"
                    echo "Enter number | a=remove all | b=back"
                    printf "> "; read remove_cmd
                    case "$remove_cmd" in
                        a|A)
                            > "$EXCLUDE_DIRS_LIST"
                            > "$EXCLUDE_LIST"
                            echo "  All exclusions removed!"; sleep 1 ;;
                        b|B) ;;
                        *)
                            if echo "$remove_cmd" | grep -q '^[0-9]\+$'; then
                                dir_to_remove=$(grep "^${remove_cmd}|" "/tmp/build_remove_dirs_$$.txt" | cut -d'|' -f2)
                                if [ -n "$dir_to_remove" ]; then
                                    grep -v "^${dir_to_remove}$" "$EXCLUDE_DIRS_LIST" > "${EXCLUDE_DIRS_LIST}.tmp"
                                    mv "${EXCLUDE_DIRS_LIST}.tmp" "$EXCLUDE_DIRS_LIST"
                                    grep -v "^${dir_to_remove}/" "$EXCLUDE_LIST" > "${EXCLUDE_LIST}.tmp"
                                    mv "${EXCLUDE_LIST}.tmp" "$EXCLUDE_LIST"
                                    echo "  Removed directory and its files: $dir_to_remove"; sleep 0.5
                                fi
                            fi ;;
                    esac
                    rm -f "/tmp/build_remove_dirs_$$.txt"
                fi
                ;;
            6)
                > "$EXCLUDE_LIST"
                > "$EXCLUDE_DIRS_LIST"
                > "$BUILD_INCLUDE_LIST"
                echo ""; echo "  All exclusions and inclusions cleared!"; sleep 1
                ;;
            7)
                # Change source commit (with month and version filters)
                if [ ! -f "$COMMIT_CACHE" ]; then
                    echo ""; echo "  Building commit cache..."; echo ""
                    total_commits=$(git rev-list --all --count 2>/dev/null || echo 0)
                    current=0
                    git log --all --format="%H|%ai|%s" 2>/dev/null | while IFS='|' read -r hash date msg; do
                        commit_size=$(git ls-tree -r -l "$hash" 2>/dev/null | awk '{
                            if ($4 ~ /^[0-9]+$/) { sum += $4 }
                        } END { print sum+0 }')
                        if [ "$commit_size" = "0" ] || [ -z "$commit_size" ]; then
                            commit_size=$(git ls-tree -r "$hash" 2>/dev/null | while read mode type hash filename; do
                                [ "$type" = "blob" ] && git cat-file -s "$hash" 2>/dev/null
                            done | awk '{sum+=$1}END{print sum+0}')
                        fi
                        [ -z "$commit_size" ] && commit_size=0
                        is_version=" "; case "$msg" in *[!0-9.]*) ;; *) case "$msg" in *.*) is_version="V" ;; esac ;; esac
                        short_date=$(echo "$date" | cut -d' ' -f1)
                        echo "${commit_size}|${hash}|${short_date}|${msg}|${is_version}" >> "$COMMIT_CACHE"
                        current=$((current+1))
                        [ $((current % 50)) -eq 0 ] && printf "\r  Processing: %d/%d commits..." "$current" "$total_commits"
                    done
                    if [ -s "$COMMIT_CACHE" ]; then
                        sort -t'|' -k3 -r "$COMMIT_CACHE" > "${COMMIT_CACHE}.sorted"
                        mv "${COMMIT_CACHE}.sorted" "$COMMIT_CACHE"
                    fi
                    build_month_cache
                    build_version_metrics   # NEW: compute version metrics
                    echo ""; echo "  Cache built with $(wc -l < "$COMMIT_CACHE") commits"; sleep 1
                fi
                current_page=1; ITEMS_PER_PAGE=5; show_versions_only=false; date_filter=""
                while true; do
                    FILTERED_COMMITS="/tmp/build_commits_filtered_$$.txt"
                    > "$FILTERED_COMMITS"
                    while IFS='|' read -r csize hash date msg is_version; do
                        [ "$show_versions_only" = true ] && [ "$is_version" != "V" ] && continue
                        [ -n "$date_filter" ] && case "$date" in ${date_filter}*) ;; *) continue ;; esac
                        echo "${csize}|${hash}|${date}|${msg}|${is_version}" >> "$FILTERED_COMMITS"
                    done < "$COMMIT_CACHE"
                    total_commits=$(wc -l < "$FILTERED_COMMITS")
                    if [ "$total_commits" -eq 0 ]; then
                        echo ""; echo "  No commits with current filters."; sleep 1; date_filter=""; continue
                    fi
                    total_pages=$(( (total_commits + ITEMS_PER_PAGE - 1) / ITEMS_PER_PAGE ))
                    start_line=$(( (current_page - 1) * ITEMS_PER_PAGE + 1 ))
                    end_line=$(( current_page * ITEMS_PER_PAGE ))
                    clear
                    echo "=== Select Source Commit (${current_page}/${total_pages}) ==="
                    filter_desc=""; [ "$show_versions_only" = true ] && filter_desc="VERSIONS "
                    if [ -n "$date_filter" ]; then
                        year=$(echo "$date_filter" | cut -d'-' -f1); month=$(echo "$date_filter" | cut -d'-' -f2)
                        case "$month" in 01) mname="January" ;; 02) mname="February" ;; 03) mname="March" ;; 04) mname="April" ;; 05) mname="May" ;; 06) mname="June" ;; 07) mname="July" ;; 08) mname="August" ;; 09) mname="September" ;; 10) mname="October" ;; 11) mname="November" ;; 12) mname="December" ;; esac
                        filter_desc="${filter_desc}${mname} ${year}"
                    fi
                    [ -z "$filter_desc" ] && filter_desc="ALL COMMITS"
                    echo "Filter: $filter_desc"
                    line_num=0; counter=1
                    > "/tmp/build_commit_map_$$.txt"
                    while IFS='|' read -r csize hash date msg is_version; do
                        line_num=$((line_num+1))
                        [ "$line_num" -lt "$start_line" ] && continue
                        [ "$line_num" -gt "$end_line" ] && break
                        size_display=$(format_file_size "$csize")
                        short_hash=$(echo "$hash" | cut -c1-7)
                        shortened_msg=$(echo "$msg" | cut -c1-30)
                        marker=""; [ -n "$SELECTED_COMMIT" ] && [ "$hash" = "$SELECTED_COMMIT" ] && marker=" << SELECTED"
                        # NEW: append version metrics if this commit is a version tag
                        version_extra=""
                        if [ "$is_version" = "V" ] && [ -f "$VERSION_METRICS_FILE" ]; then
                            metrics=$(grep "^${hash}|" "$VERSION_METRICS_FILE" 2>/dev/null)
                            if [ -n "$metrics" ]; then
                                days=$(echo "$metrics" | cut -d'|' -f2)
                                sub_count=$(echo "$metrics" | cut -d'|' -f3)
                                label=$(echo "$metrics" | cut -d'|' -f4)
                                lines_added=$(echo "$metrics" | cut -d'|' -f5)
                                [ -z "$lines_added" ] && lines_added=0
                                if [ "$sub_count" -gt 0 ] 2>/dev/null; then
                                    lines_per_patch=$(( lines_added / sub_count ))
                                else
                                    lines_per_patch=0
                                fi
                                if [ "$days" -gt 0 ] 2>/dev/null; then
                                    lines_per_day=$(( lines_added / days ))
                                else
                                    lines_per_day=0
                                fi
                                case "$label" in
                                    "micro-patches") label_short="micro-patch" ;;
                                    "patches") label_short="patch" ;;
                                    "minors") label_short="minor" ;;
                                    *) label_short="$label" ;;
                                esac
                                version_extra=" (${days}d | ${sub_count} ${label_short} | +${lines_added} lines | ${lines_per_patch} lines/${label_short} | ${lines_per_day} lines/day)"
                            fi
                        fi
                        printf "  %2s. %8s %s %s %s%s%s\n" "$counter" "$size_display" "$short_hash" "$date" "$shortened_msg" "$version_extra" "$marker"
                        echo "${counter}|${hash}|${msg}" >> "/tmp/build_commit_map_$$.txt"
                        counter=$((counter+1))
                    done < "$FILTERED_COMMITS"
                    echo ""; echo "n=next p=previous v=versions a=all m=month c=HEAD r=refresh b=back"
                    printf "> "; read cmd
                    case "$cmd" in
                        n|N) [ "$current_page" -lt "$total_pages" ] && current_page=$((current_page+1)) ;;
                        p|P) [ "$current_page" -gt 1 ] && current_page=$((current_page-1)) ;;
                        v|V) show_versions_only=true; date_filter=""; current_page=1 ;;
                        a|A) show_versions_only=false; date_filter=""; current_page=1 ;;
                        m|M)
                            if [ ! -f "$MONTH_CACHE" ]; then build_month_cache; fi
                            month_page=1; MONTHS_PER_PAGE=5
                            total_months=$(wc -l < "$MONTH_CACHE")
                            total_month_pages=$(( (total_months + MONTHS_PER_PAGE - 1) / MONTHS_PER_PAGE ))
                            while true; do
                                clear; echo "=== Select Month ==="
                                month_start=$(( (month_page-1)*MONTHS_PER_PAGE+1 )); month_end=$(( month_page*MONTHS_PER_PAGE ))
                                month_counter=1
                                while IFS='|' read -r ym year month_name commit_count; do
                                    [ "$month_counter" -lt "$month_start" ] && month_counter=$((month_counter+1)) && continue
                                    [ "$month_counter" -gt "$month_end" ] && break
                                    marker=""; [ "$ym" = "$date_filter" ] && marker=" << SELECTED"
                                    printf "  %2s. %s %s (%s commits)%s\n" "$month_counter" "$month_name" "$year" "$commit_count" "$marker"
                                    month_counter=$((month_counter+1))
                                done < "$MONTH_CACHE"
                                echo ""; echo "n=next p=previous c=clear b=back"
                                printf "> "; read month_cmd
                                case "$month_cmd" in
                                    n|N) [ "$month_page" -lt "$total_month_pages" ] && month_page=$((month_page+1)) ;;
                                    p|P) [ "$month_page" -gt 1 ] && month_page=$((month_page-1)) ;;
                                    c|C) date_filter=""; current_page=1; break ;;
                                    b|B) break ;;
                                    *)
                                        if echo "$month_cmd" | grep -q '^[0-9]\+$'; then
                                            selected_month=$(sed -n "${month_cmd}p" "$MONTH_CACHE" | cut -d'|' -f1)
                                            if [ -n "$selected_month" ]; then
                                                date_filter="$selected_month"; current_page=1
                                                echo ""; echo "  Filter set to: $(sed -n "${month_cmd}p" "$MONTH_CACHE" | cut -d'|' -f3) $(sed -n "${month_cmd}p" "$MONTH_CACHE" | cut -d'|' -f2)"
                                                sleep 1; break
                                            fi
                                        fi ;;
                                esac
                            done
                            ;;
                        r|R) rm -f "$COMMIT_CACHE" "$MONTH_CACHE" "$VERSION_METRICS_FILE"; echo ""; echo "  Cache cleared."; sleep 1; break ;;
                        c|C) SELECTED_COMMIT=""; SELECTED_COMMIT_MSG=""; date_filter=""
                            > "$EXCLUDE_LIST"; > "$EXCLUDE_DIRS_LIST"; load_files_from_commit ""
                            echo ""; echo "  Switched to HEAD"; sleep 1; break ;;
                        b|B) break ;;
                        *)
                            if echo "$cmd" | grep -q '^[0-9]\+$'; then
                                selected=$(grep "^${cmd}|" "/tmp/build_commit_map_$$.txt" | head -1)
                                if [ -n "$selected" ]; then
                                    SELECTED_COMMIT=$(echo "$selected" | cut -d'|' -f2)
                                    SELECTED_COMMIT_MSG=$(echo "$selected" | cut -d'|' -f3)
                                    > "$EXCLUDE_LIST"; > "$EXCLUDE_DIRS_LIST"; load_files_from_commit "$SELECTED_COMMIT"
                                    echo ""; echo "  Switched to commit: $SELECTED_COMMIT_MSG"; sleep 1; break
                                fi
                            fi ;;
                    esac
                    rm -f "/tmp/build_commit_map_$$.txt"
                done
                rm -f "$FILTERED_COMMITS" "/tmp/build_commit_map_$$.txt"
                ;;
            8)
                if [ "$BUILD_TAR" = true ]; then
                    BUILD_TAR=false; echo ""; echo "  Output: Directory"
                else
                    BUILD_TAR=true; echo ""; echo "  Output: Tar.gz Archive"
                fi
                sleep 1
                ;;
            9)
                # NEW: Navigate filesystem to include files
                navigate_filesystem_for_inclusion
                ;;
            s|S)
                clear; echo "=== Save Build Configuration ==="
                list_saved_configurations || echo "No saved configurations yet."
                echo ""; printf "Enter save name (alphanumeric, dashes, underscores, empty to cancel): "; read save_name
                if [ -n "$save_name" ]; then
                    save_name=$(echo "$save_name" | sed 's/[^a-zA-Z0-9_-]/_/g')
                    save_build_configuration "$save_name"; sleep 1
                fi
                ;;
            l|L)
                clear; echo "=== Load Build Configuration ==="
                SAVE_COUNT_FILE="/tmp/build_save_count_$$.txt"; > "$SAVE_COUNT_FILE"
                save_number=1
                while IFS= read -r line; do
                    case "$line" in
                        \[SAVE:*) name=$(echo "$line" | sed 's/^\[SAVE://;s/\]$//')
                            printf "  %2s. %s\n" "$save_number" "$name"
                            echo "${save_number}|${name}" >> "$SAVE_COUNT_FILE"
                            save_number=$((save_number+1)) ;;
                    esac
                done < "$BUILD_SAVE_FILE"
                total_saves=$((save_number-1))
                if [ "$total_saves" -eq 0 ]; then
                    echo "No saved configurations found."; rm -f "$SAVE_COUNT_FILE"; sleep 1
                else
                    echo ""; echo "Enter number to load, name, or b=cancel"
                    printf "> "; read load_input
                    if [ "$load_input" != "b" ] && [ -n "$load_input" ]; then
                        load_name=""
                        if echo "$load_input" | grep -q '^[0-9]\+$'; then
                            load_name=$(grep "^${load_input}|" "$SAVE_COUNT_FILE" | cut -d'|' -f2)
                            [ -z "$load_name" ] && echo "Invalid number." && rm -f "$SAVE_COUNT_FILE" && sleep 1 && continue
                        else
                            load_name="$load_input"
                            if ! grep -q "^\[SAVE:${load_name}\]$" "$BUILD_SAVE_FILE"; then
                                echo "Save '${load_name}' not found."; rm -f "$SAVE_COUNT_FILE"; sleep 1; continue
                            fi
                        fi
                        if load_build_configuration "$load_name"; then
                            if [ -n "$BUILD_SELECTED_COMMIT" ]; then
                                load_files_from_commit "$BUILD_SELECTED_COMMIT"
                            else
                                load_files_from_commit ""
                            fi
                            echo "Configuration loaded: $load_name"; sleep 1
                        else
                            echo "Failed to load configuration."; sleep 1
                        fi
                    fi
                fi
                rm -f "$SAVE_COUNT_FILE"
                ;;
            d|D)
                clear; echo "=== Delete Build Configuration ==="
                SAVE_COUNT_FILE="/tmp/build_save_count_$$.txt"; > "$SAVE_COUNT_FILE"
                save_number=1
                while IFS= read -r line; do
                    case "$line" in
                        \[SAVE:*) name=$(echo "$line" | sed 's/^\[SAVE://;s/\]$//')
                            printf "  %2s. %s\n" "$save_number" "$name"
                            echo "${save_number}|${name}" >> "$SAVE_COUNT_FILE"
                            save_number=$((save_number+1)) ;;
                    esac
                done < "$BUILD_SAVE_FILE"
                total_saves=$((save_number-1))
                if [ "$total_saves" -eq 0 ]; then
                    echo "No saved configurations found."; rm -f "$SAVE_COUNT_FILE"; sleep 1
                else
                    echo ""; echo "Enter number or name to delete (b=cancel)"
                    printf "> "; read delete_input
                    if [ "$delete_input" != "b" ] && [ -n "$delete_input" ]; then
                        delete_name=""
                        if echo "$delete_input" | grep -q '^[0-9]\+$'; then
                            delete_name=$(grep "^${delete_input}|" "$SAVE_COUNT_FILE" | cut -d'|' -f2)
                            [ -z "$delete_name" ] && echo "Invalid number." && rm -f "$SAVE_COUNT_FILE" && sleep 1 && continue
                        else
                            delete_name="$delete_input"
                        fi
                        printf "Are you sure you want to delete '%s'? (y/n): " "$delete_name"; read confirm
                        if [ "$confirm" = "y" ] || [ "$confirm" = "Y" ]; then
                            delete_saved_configuration "$delete_name"; sleep 1
                        fi
                    fi
                fi
                rm -f "$SAVE_COUNT_FILE"
                ;;
            0) break ;;
            q|Q)
                rm -f "$EXCLUDE_LIST" "$EXCLUDE_DIRS_LIST" "$BUILD_INCLUDE_LIST" "$BUILD_FILES_LIST" "$BUILD_DIRS_LIST" "$COMMIT_CACHE" "$MONTH_CACHE" "$VERSION_METRICS_FILE"
                echo ""; echo "  Build cancelled."; exit 0
                ;;
            *) echo ""; echo "  Invalid choice. Press Enter..."; read dummy ;;
        esac
    done
    
    # CRITICAL FIX: Export all configuration variables explicitly
    export BUILD_SELECTED_COMMIT="$SELECTED_COMMIT"
    export BUILD_SELECTED_COMMIT_MSG="$SELECTED_COMMIT_MSG"
    export BUILD_EXCLUDE_DIRS_LIST="$EXCLUDE_DIRS_LIST"
    export BUILD_INCLUDE_LIST
    export EXCLUDE_LIST
    export EXCLUDE_DIRS_LIST
    
    clear
    stats=$(calculate_build_stats)
    build_size=$(echo "$stats" | cut -d'|' -f1)
    build_file_count=$(echo "$stats" | cut -d'|' -f2)
    incl_files=$(wc -l < "$BUILD_INCLUDE_LIST" 2>/dev/null || echo 0)
    echo "=== FINAL BUILD SUMMARY ==="
    if [ -z "$SELECTED_COMMIT" ]; then echo "Source: HEAD (current working tree)"
    else echo "Source: $(echo "$SELECTED_COMMIT_MSG" | cut -c1-30)"; fi
    echo "Output: $([ "$BUILD_TAR" = true ] && echo "Tar.gz Archive" || echo "Directory")"
    echo "Size: $(format_file_size "$build_size") | Files: $build_file_count"
    echo "Excluded: $(wc -l < "$EXCLUDE_LIST" 2>/dev/null || echo 0) files, $(wc -l < "$EXCLUDE_DIRS_LIST" 2>/dev/null || echo 0) directories"
    echo "Included from filesystem: $incl_files files"
    if [ -s "$EXCLUDE_DIRS_LIST" ]; then
        echo "Excluded directories:"; disp_count=0
        while IFS= read -r dir; do
            [ $disp_count -ge 5 ] && { echo "  ... more"; break; }
            echo "  ${dir}"; disp_count=$((disp_count+1))
        done < "$EXCLUDE_DIRS_LIST"
    fi
    echo ""; printf "Save this configuration? (y/n): "; read save_choice
    if [ "$save_choice" = "y" ] || [ "$save_choice" = "Y" ]; then
        printf "Enter save name: "; read save_name
        save_name=$(echo "$save_name" | sed 's/[^a-zA-Z0-9_-]/_/g')
        [ -n "$save_name" ] && save_build_configuration "$save_name"
    fi
    rm -f "$BUILD_FILES_LIST" "$BUILD_DIRS_LIST" "$COMMIT_CACHE" "$MONTH_CACHE" "$VERSION_METRICS_FILE"
    return 0
}

# Main build function - CRITICAL FIX: Properly handles filesystem inclusions from saved configs
do_build() {
    log_message "Starting build process..."
    
    if ! command -v git >/dev/null 2>&1 || ! git rev-parse --git-dir >/dev/null 2>&1; then
        log_message "Error: Not in a git repository."
        echo "Error: Build mode requires a git repository"
        exit 1
    fi
    
    # Determine commit
    if [ -z "$BUILD_SELECTED_COMMIT" ]; then
        BUILD_COMMIT="HEAD"
    else
        BUILD_COMMIT="$BUILD_SELECTED_COMMIT"
    fi
    
    # Build name
    if [ "$BUILD_MESSAGE_MODE" = true ]; then
        BUILD_COMMIT_MSG=$(git log -1 --pretty=%B "$BUILD_COMMIT" | head -n1)
        if [ -n "$BUILD_COMMIT_MSG" ]; then
            build_name=$(echo "$BUILD_COMMIT_MSG" | tr ' ' '_' | sed 's/[^a-zA-Z0-9._-]/_/g' | sed 's/__*/_/g' | sed 's/^_//' | sed 's/_$//')
            [ -z "$build_name" ] && build_name="build"
        else
            build_name="build_$(date +%Y%m%d_%H%M%S)"
        fi
    else
        build_version=$(calculate_build_version "$BUILD_COMMIT")
        if [ -n "$build_version" ]; then
            build_name="$build_version"
        else
            BUILD_COMMIT_MSG=$(git log -1 --pretty=%B "$BUILD_COMMIT" | head -n1)
            if [ -n "$BUILD_COMMIT_MSG" ]; then
                build_name=$(echo "$BUILD_COMMIT_MSG" | tr ' ' '_' | sed 's/[^a-zA-Z0-9._-]/_/g' | sed 's/__*/_/g' | sed 's/^_//' | sed 's/_$//')
            fi
            [ -z "$build_name" ] && build_name="build_$(date +%Y%m%d_%H%M%S)"
        fi
    fi
    
    BUILD_COMMIT_MSG=$(git log -1 --pretty=%B "$BUILD_COMMIT" | head -n1)
    
    # --version handling
    if [ -n "$BUILD_VERSION" ]; then
        if [ "$BUILD_VERSION" = "latest" ]; then
            version_tags=$(git tag --sort=-creatordate | grep -E '^[0-9]+\.[0-9]+(\.[0-9]+)?$')
            if [ -n "$version_tags" ]; then
                latest_tag=$(echo "$version_tags" | head -1)
                BUILD_COMMIT=$(git rev-list -n 1 "$latest_tag" 2>/dev/null)
                BUILD_COMMIT_MSG="$latest_tag"
            else
                version_commit=$(git log --all --oneline --grep='^[0-9]\+\.[0-9]\+\(\.[0-9]\+\)\?$' --format="%H|%s" | head -1)
                if [ -n "$version_commit" ]; then
                    BUILD_COMMIT=$(echo "$version_commit" | cut -d'|' -f1)
                    BUILD_COMMIT_MSG=$(echo "$version_commit" | cut -d'|' -f2)
                else
                    echo "Error: No version tags or commit messages found."; exit 1
                fi
            fi
        else
            if git rev-parse "$BUILD_VERSION" >/dev/null 2>&1; then
                BUILD_COMMIT=$(git rev-list -n 1 "$BUILD_VERSION" 2>/dev/null)
            else
                BUILD_COMMIT=$(git log --all --oneline --grep="^${BUILD_VERSION}$" --format="%H" | head -1)
                [ -z "$BUILD_COMMIT" ] && BUILD_COMMIT=$(git log --all --oneline --grep="${BUILD_VERSION}" --format="%H" | head -1)
                if [ -z "$BUILD_COMMIT" ]; then
                    echo "Error: Version '$BUILD_VERSION' not found."; exit 1
                fi
            fi
            BUILD_COMMIT_MSG="$BUILD_VERSION"
        fi
        if [ "$BUILD_MESSAGE_MODE" != true ]; then
            build_version=$(calculate_build_version "$BUILD_COMMIT")
            [ -n "$build_version" ] && build_name="$build_version"
        fi
    fi
    
    if [ "$BUILD_CONFIG" = true ]; then
        build_config_interface
        if [ -n "$BUILD_SELECTED_COMMIT" ]; then
            BUILD_COMMIT="$BUILD_SELECTED_COMMIT"
            BUILD_COMMIT_MSG="$BUILD_SELECTED_COMMIT_MSG"
            if [ "$BUILD_MESSAGE_MODE" != true ]; then
                build_version=$(calculate_build_version "$BUILD_COMMIT")
                [ -n "$build_version" ] && build_name="$build_version"
            fi
        fi
    fi
    
    build_base_dir="$REPO_DIR/build"
    mkdir -p "$build_base_dir"
    build_path="$build_base_dir/$build_name"
    
    log_message "Build name: $build_name"
    log_message "Build path: $build_path"
    log_message "Output format: $([ "$BUILD_TAR" = true ] && echo "Tar.gz Archive" || echo "Directory")"
    
    temp_build="/tmp/build_$$"
    rm -rf "$temp_build"; mkdir -p "$temp_build"
    
    # =========================================================================
    # CRITICAL FIX: Determine the correct include list to use
    # =========================================================================
    # The include list can come from multiple sources:
    # 1. BUILD_INCLUDE_LIST variable (set by build_config_interface or load_build_configuration)
    # 2. SAVED_INCLUDE_LIST variable (persistent copy created by load_build_configuration)
    # 3. Standard temp file pattern: /tmp/build_include_$$.txt
    #
    # We need to find the actual file that has the inclusions
    # =========================================================================
    
    ACTUAL_INCLUDE_LIST=""
    
    # Check if BUILD_INCLUDE_LIST points to an existing file with content
    if [ -n "$BUILD_INCLUDE_LIST" ] && [ -f "$BUILD_INCLUDE_LIST" ] && [ -s "$BUILD_INCLUDE_LIST" ]; then
        ACTUAL_INCLUDE_LIST="$BUILD_INCLUDE_LIST"
        log_message "Found include list from BUILD_INCLUDE_LIST: $BUILD_INCLUDE_LIST ($(wc -l < "$BUILD_INCLUDE_LIST") files)"
    fi
    
    # If not found, check SAVED_INCLUDE_LIST (persistent copy from load)
    if [ -z "$ACTUAL_INCLUDE_LIST" ] && [ -n "$SAVED_INCLUDE_LIST" ] && [ -f "$SAVED_INCLUDE_LIST" ] && [ -s "$SAVED_INCLUDE_LIST" ]; then
        ACTUAL_INCLUDE_LIST="$SAVED_INCLUDE_LIST"
        log_message "Found include list from SAVED_INCLUDE_LIST: $SAVED_INCLUDE_LIST ($(wc -l < "$SAVED_INCLUDE_LIST") files)"
    fi
    
    # If still not found, look for any build_include_*.txt files that might have been created
    if [ -z "$ACTUAL_INCLUDE_LIST" ]; then
        for possible_file in /tmp/build_include_*.txt; do
            if [ -f "$possible_file" ] && [ -s "$possible_file" ]; then
                # Skip the template file itself if it exists empty
                [ "$possible_file" = "/tmp/build_include_$$.txt" ] && [ ! -s "$possible_file" ] && continue
                ACTUAL_INCLUDE_LIST="$possible_file"
                log_message "Found include list by pattern matching: $possible_file ($(wc -l < "$possible_file") files)"
                break
            fi
        done
    fi
    
    # =========================================================================
    # Also determine exclusion lists
    # =========================================================================
    
    ACTUAL_EXCLUDE_LIST=""
    ACTUAL_EXCLUDE_DIRS_LIST=""
    
    if [ -n "$EXCLUDE_LIST" ] && [ -f "$EXCLUDE_LIST" ] && [ -s "$EXCLUDE_LIST" ]; then
        ACTUAL_EXCLUDE_LIST="$EXCLUDE_LIST"
        log_message "Found exclude list: $EXCLUDE_LIST ($(wc -l < "$EXCLUDE_LIST") files)"
    fi
    
    if [ -n "$BUILD_EXCLUDE_DIRS_LIST" ] && [ -f "$BUILD_EXCLUDE_DIRS_LIST" ] && [ -s "$BUILD_EXCLUDE_DIRS_LIST" ]; then
        ACTUAL_EXCLUDE_DIRS_LIST="$BUILD_EXCLUDE_DIRS_LIST"
        log_message "Found exclude dirs list: $BUILD_EXCLUDE_DIRS_LIST ($(wc -l < "$BUILD_EXCLUDE_DIRS_LIST") directories)"
    elif [ -n "$EXCLUDE_DIRS_LIST" ] && [ -f "$EXCLUDE_DIRS_LIST" ] && [ -s "$EXCLUDE_DIRS_LIST" ]; then
        ACTUAL_EXCLUDE_DIRS_LIST="$EXCLUDE_DIRS_LIST"
        log_message "Found exclude dirs list: $EXCLUDE_DIRS_LIST ($(wc -l < "$EXCLUDE_DIRS_LIST") directories)"
    fi
    
    # =========================================================================
    # STEP 1: Extract files from git
    # =========================================================================
    
    git archive "$BUILD_COMMIT" | (cd "$temp_build" && tar xf -)
    if [ $? -ne 0 ]; then
        echo "Error: Failed to extract files from git"; rm -rf "$temp_build"; exit 1
    fi
    
    log_message "Extracted git archive to temporary build directory"
    
    # =========================================================================
    # STEP 2: Apply exclusions (remove unwanted files/directories)
    # =========================================================================
    
    if [ -n "$ACTUAL_EXCLUDE_DIRS_LIST" ]; then
        while IFS= read -r excluded_dir; do
            [ -z "$excluded_dir" ] && continue
            if [ -e "$temp_build/$excluded_dir" ]; then
                rm -rf "$temp_build/$excluded_dir"
                log_message "Excluded directory: $excluded_dir"
            fi
        done < "$ACTUAL_EXCLUDE_DIRS_LIST"
    fi
    
    if [ -n "$ACTUAL_EXCLUDE_LIST" ]; then
        while IFS= read -r excluded_file; do
            [ -z "$excluded_file" ] && continue
            if [ -e "$temp_build/$excluded_file" ]; then
                rm -rf "$temp_build/$excluded_file"
                log_message "Excluded file: $excluded_file"
            fi
        done < "$ACTUAL_EXCLUDE_LIST"
    fi
    
    # =========================================================================
    # STEP 3: Apply inclusions (copy gitignored files from filesystem)
    # THIS IS THE CRITICAL FIX - was missing/not working for saved configs
    # =========================================================================
    
    if [ -n "$ACTUAL_INCLUDE_LIST" ]; then
        log_message "========================================="
        log_message "Applying filesystem inclusions..."
        log_message "Include list: $ACTUAL_INCLUDE_LIST"
        log_message "Files to include: $(wc -l < "$ACTUAL_INCLUDE_LIST")"
        log_message "========================================="
        
        while IFS= read -r included_file; do
            [ -z "$included_file" ] && continue
            
            # Remove any leading/trailing whitespace
            included_file=$(echo "$included_file" | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//')
            [ -z "$included_file" ] && continue
            
            source_path="$REPO_DIR/$included_file"
            dest_path="$temp_build/$included_file"
            
            if [ -f "$source_path" ]; then
                # Create parent directory if needed
                mkdir -p "$(dirname "$dest_path")"
                # Copy file preserving permissions and timestamps
                cp -p "$source_path" "$dest_path"
                log_message "  ✓ Included file from filesystem: $included_file"
            elif [ -d "$source_path" ]; then
                # Create directory and copy contents
                mkdir -p "$dest_path"
                # Copy visible files
                cp -rp "$source_path"/* "$dest_path"/ 2>/dev/null || true
                # Copy hidden files
                cp -rp "$source_path"/.[!.]* "$dest_path"/ 2>/dev/null || true
                log_message "  ✓ Included directory from filesystem: $included_file"
            else
                log_message "  ⚠ Warning: Included path not found on filesystem: $included_file (source: $source_path)"
            fi
        done < "$ACTUAL_INCLUDE_LIST"
        
        log_message "========================================="
        log_message "Filesystem inclusion complete"
        log_message "========================================="
    else
        log_message "No filesystem inclusions specified (no include list found)"
    fi
    
    # =========================================================================
    # STEP 4: Clean up empty directories and finalize
    # =========================================================================
    
    find "$temp_build" -type d -empty -delete 2>/dev/null
    
    file_count=$(find "$temp_build" -type f | wc -l)
    
    # Clean up temp files (but keep the include list if it's from a saved config)
    # Only clean up exclusion lists that are PID-specific
    for cleanup_file in "$EXCLUDE_LIST" "$EXCLUDE_DIRS_LIST" "$BUILD_EXCLUDE_DIRS_LIST"; do
        if [ -n "$cleanup_file" ] && [ -f "$cleanup_file" ]; then
            case "$cleanup_file" in
                */build_exclude_$$.txt|*/build_exclude_dirs_$$.txt)
                    rm -f "$cleanup_file"
                    ;;
            esac
        fi
    done
    
    # Clean up build files lists
    rm -f "$BUILD_FILES_LIST" "$BUILD_DIRS_LIST" 2>/dev/null
    
    # NOTE: We intentionally keep the include list file so it can be reused
    # The SAVED_INCLUDE_LIST persists across runs
    
    # =========================================================================
    # STEP 5: Create the final output (tar.gz or directory)
    # =========================================================================
    
    if [ "$BUILD_TAR" = true ]; then
        tar_file="$build_path.tar.gz"
        [ -f "$tar_file" ] && rm -f "$tar_file"
        # Wrap files in directory to prevent tar bomb on extraction
        mkdir -p "$temp_build/$build_name"
        # Move all files including hidden ones
        for item in "$temp_build"/* "$temp_build"/.[!.]* "$temp_build"/..?*; do
            [ -e "$item" ] || continue
            [ "$item" = "$temp_build/$build_name" ] && continue
            mv "$item" "$temp_build/$build_name/" 2>/dev/null
        done
        (cd "$temp_build" && tar -czf "$tar_file" "$build_name")
        if [ $? -eq 0 ]; then
            archive_size=$(ls -lh "$tar_file" | awk '{print $5}')
            echo ""; echo "========================================="; echo "  BUILD COMPLETE"; echo "========================================="
            echo "  Archive: $tar_file"; echo "  Size: $archive_size"; echo "  Files: $file_count"; echo "  Source: $BUILD_COMMIT_MSG"
            if [ -n "$ACTUAL_INCLUDE_LIST" ]; then
                echo "  Included from filesystem: $(wc -l < "$ACTUAL_INCLUDE_LIST" 2>/dev/null || echo 0) files"
            fi
            echo ""
           # Only create info file if explicitly requested
if [ "$BUILD_INFO_FILE" = true ]; then
    cat > "${tar_file}.info" <<EOF
Build Name: $build_name
Build Date: $(date)
Source Commit: $(git rev-parse "$BUILD_COMMIT" 2>/dev/null)
Commit Message: $BUILD_COMMIT_MSG
Files: $file_count
Filesystem Inclusions: $(wc -l < "$ACTUAL_INCLUDE_LIST" 2>/dev/null || echo 0)
EOF
fi
        else
            echo "Error: Failed to create tar.gz archive"; cd "$REPO_DIR"; rm -rf "$temp_build"; exit 1
        fi
        cd "$REPO_DIR" >/dev/null 2>&1
        rm -rf "$temp_build"
    else
        [ -d "$build_path" ] && rm -rf "$build_path"
        mv "$temp_build" "$build_path"
        if [ $? -eq 0 ]; then
            dir_size=$(du -sh "$build_path" 2>/dev/null | awk '{print $1}')
            echo ""; echo "========================================="; echo "  BUILD COMPLETE"; echo "========================================="
            echo "  Directory: $build_path"; echo "  Size: $dir_size"; echo "  Files: $file_count"; echo "  Source: $BUILD_COMMIT_MSG"
            if [ -n "$ACTUAL_INCLUDE_LIST" ]; then
                echo "  Included from filesystem: $(wc -l < "$ACTUAL_INCLUDE_LIST" 2>/dev/null || echo 0) files"
            fi
            echo ""
            # Only create info file if explicitly requested
if [ "$BUILD_INFO_FILE" = true ]; then
    cat > "$build_path/BUILD_INFO.txt" <<EOF
Build Name: $build_name
Build Date: $(date)
Source Commit: $(git rev-parse "$BUILD_COMMIT" 2>/dev/null)
Commit Message: $BUILD_COMMIT_MSG
Files: $file_count
Filesystem Inclusions: $(wc -l < "$ACTUAL_INCLUDE_LIST" 2>/dev/null || echo 0)
EOF
fi
        else
            echo "Error: Failed to create build directory"; rm -rf "$temp_build"; exit 1
        fi
    fi
    log_message "Build process completed"
    exit 0
}

# =============================================================================
# END OF BUILD SYSTEM FUNCTIONS
# =============================================================================

# =============================================================================
# FUNCTION DEFINITIONS (Ash-compatible versions - UNCHANGED)
# =============================================================================

show_help() {
    echo "Usage: $0 [OPTIONS]"
    echo "Install $PROJECT_NAME - $PROJECT_DESCRIPTION"
    echo
    echo "Options:"
    echo "  -h, --help       Show this help"
    echo "  -log             Enable installation logging"
    echo "  --skip-debs      Skip .deb package installation"
    echo "  --local-dir      Run commands from current directory"
    echo "  --no-preserve    Don't preserve files during update"
    echo "  --node           Auto-install Node.js if missing (requires internet)"
    echo "  --nodejs         Same as --node"
    echo "  --update, -u     Force update without interactive menu"
    echo "  --remove, -r     Force remove existing installation without interactive menu"
    echo "  --reinstall, -ru Force remove existing then install fresh (remove + update)"
    echo "  --dev            Normal install + extra dev-only commands (see *_DEV lists)"
    echo "  --env            Manage system-level installer environment presets"
    echo "  --build          Create a build from the last commit"
    echo "  --tar            Create a tar.gz archive (use with --build)"
    echo "  --config         Interactive file exclusion (use with --build)"
    echo "  --message        Use commit message for build naming (default: version-based)"
    echo "  --version [VER]  Build from a specific version or latest version (use with --build)"
    echo
    echo "Build examples:"
    echo "  $0 --build                    Create build directory from last commit"
    echo "  $0 --build --tar              Create tar.gz archive from last commit"
    echo "  $0 --build --config           Interactive exclusion before directory build"
    echo "  $0 --build --tar --config     Interactive exclusion before tar.gz build"
    echo "  $0 --build --message          Use commit message for naming"
    echo "  $0 --build mysave             Build using saved configuration 'mysave' (uses saved tar setting)"
    echo "  $0 --build --tar mysave       Build using saved config but force tar.gz output"
    echo
    echo "Installation management examples:"
    echo "  $0 -u                         Force update (no interactive menu)"
    echo "  $0 -r                         Force remove (no interactive menu)"
    echo "  $0 -ru                        Force remove then reinstall fresh"
    echo
    echo "Environment preset examples:"
    echo "  $0 --env                      Open the system-level presets menu"
    echo "                                (toggle FORCE_DEV to always install with --dev)"
    echo "  Config file: /etc/$PROJECT_NAME-installer.env"
    echo
    echo "Commands will be created for:"
    
    for cmd in $NODE_ENTRY_POINTS_CMD; do
        echo "  $cmd"
    done
    
    if [ "$DEV_MODE" = true ] && [ -n "$NODE_ENTRY_POINTS_CMD_DEV" ]; then
        for cmd in $NODE_ENTRY_POINTS_CMD_DEV; do
            echo "  $cmd (dev)"
        done
    fi
    
    if [ -n "$SHELL_SCRIPTS_CMD" ]; then
        for cmd in $SHELL_SCRIPTS_CMD; do
            echo "  $cmd (shell script)"
        done
    fi
    
    if [ "$DEV_MODE" = true ] && [ -n "$SHELL_SCRIPTS_CMD_DEV" ]; then
        for cmd in $SHELL_SCRIPTS_CMD_DEV; do
            echo "  $cmd (dev shell script)"
        done
    fi
    
    echo "  wsave"
    echo "  git-config"
    echo
    echo "Working directory configuration:"
    
    for cmd in $NODE_ENTRY_POINTS_CMD; do
        working_dir=$(get_command_working_dir "$cmd")
        echo "  $cmd: $working_dir"
    done
    
    if [ "$DEV_MODE" = true ] && [ -n "$NODE_ENTRY_POINTS_CMD_DEV" ]; then
        for cmd in $NODE_ENTRY_POINTS_CMD_DEV; do
            working_dir=$(get_command_working_dir "$cmd")
            echo "  $cmd: $working_dir (dev)"
        done
    fi
    
    if [ -n "$SHELL_SCRIPTS_CMD" ]; then
        for cmd in $SHELL_SCRIPTS_CMD; do
            working_dir=$(get_command_working_dir "$cmd")
            echo "  $cmd: $working_dir (bash→ash fallback)"
        done
    fi
    
    if [ "$DEV_MODE" = true ] && [ -n "$SHELL_SCRIPTS_CMD_DEV" ]; then
        for cmd in $SHELL_SCRIPTS_CMD_DEV; do
            working_dir=$(get_command_working_dir "$cmd")
            echo "  $cmd: $working_dir (dev shell script, bash→ash fallback)"
        done
    fi
    
    echo "  git-config: global"
    echo
    echo "pkg command features:"
    echo "  pkg start                    Create package.json (if missing) with version 0.0.1 and type:module"
    echo "  pkg run <script> [args...]   Run npm script from any package.json with arguments"
    echo "  pkg version <type|ver>        Update version (major|minor|patch|X.Y.Z) and git commit"
    echo
    echo "pack command features:"
    echo "  pack [path1] [path2] ...     Compare directories and show differences"
    echo "  Examples:"
    echo "    pack path/to/project              Compare single directory with itself"
    echo "    pack path/to/one path/to/two      Compare two directories"
    echo "    pack path/one path/two path/three Compare multiple directories"
    exit 0
}

detect_ubuntu_variant() {
    if command -v dpkg >/dev/null 2>&1 && dpkg -l 2>/dev/null | grep -q ubuntu-desktop; then
        echo "desktop"
    else
        echo "server"
    fi
}

# Detect Linux distribution for package management
detect_distro() {
    if [ -f /etc/os-release ]; then
        . /etc/os-release
        echo "$ID"
    elif [ -f /etc/debian_version ]; then
        echo "debian"
    elif [ -f /etc/redhat-release ]; then
        echo "rhel"
    elif [ -f /etc/arch-release ]; then
        echo "arch"
    else
        echo "unknown"
    fi
}

# Check for internet connectivity
check_internet() {
    log_message "Checking internet connectivity..."
    if command -v wget >/dev/null 2>&1; then
        wget -q --spider http://google.com 2>/dev/null && return 0
    elif command -v curl >/dev/null 2>&1; then
        curl -s --head http://google.com >/dev/null 2>&1 && return 0
    elif command -v ping >/dev/null 2>&1; then
        ping -c 1 -W 2 google.com >/dev/null 2>&1 && return 0
    fi
    return 1
}

# Check if Node.js is installed
check_node() {
    if command -v node >/dev/null 2>&1; then
        node_version=$(node --version 2>/dev/null)
        log_message "Node.js is already installed: $node_version"
        return 0
    else
        log_message "Node.js is not installed"
        return 1
    fi
}

# =============================================================================
# NODE.JS INSTALLATION FUNCTIONS
# Pattern: Try direct install first → if fails → update → retry install
# =============================================================================

# Install Node.js using apt (Ubuntu/Debian/Mint/Pop/Elementary/Zorin)
install_nodejs_apt() {
    echo "Attempting direct Node.js installation..."
    
    # Try direct install first
    if sudo apt install -y nodejs 2>/dev/null; then
        echo "Node.js installed successfully"
        return 0
    fi
    
    # Direct install failed - update package lists and retry
    echo "Direct installation failed. Updating package lists..."
    if sudo apt update 2>/dev/null; then
        echo "Package lists updated. Retrying Node.js installation..."
        if sudo apt install -y nodejs 2>/dev/null; then
            echo "Node.js installed successfully after update"
            return 0
        fi
    fi
    
    echo "Failed to install Node.js after update"
    return 1
}

# Install Node.js using dnf (Fedora/RHEL 8+/CentOS 8+/Rocky/AlmaLinux)
install_nodejs_dnf() {
    echo "Attempting direct Node.js installation with DNF..."
    
    # Try direct install first
    if sudo dnf install -y nodejs 2>/dev/null; then
        echo "Node.js installed successfully"
        return 0
    fi
    
    # Direct install failed - update metadata and retry
    echo "Direct installation failed. Updating package metadata..."
    if sudo dnf makecache 2>/dev/null; then
        echo "Metadata updated. Retrying Node.js installation..."
        if sudo dnf install -y nodejs 2>/dev/null; then
            echo "Node.js installed successfully after update"
            return 0
        fi
    fi
    
    echo "Failed to install Node.js after update"
    return 1
}

# Install Node.js using yum (RHEL/CentOS 7 and older)
install_nodejs_yum() {
    echo "Attempting direct Node.js installation with YUM..."
    
    # Try direct install first
    if sudo yum install -y nodejs 2>/dev/null; then
        echo "Node.js installed successfully"
        return 0
    fi
    
    # Direct install failed - update metadata and retry
    echo "Direct installation failed. Updating package metadata..."
    if sudo yum makecache 2>/dev/null; then
        echo "Metadata updated. Retrying Node.js installation..."
        if sudo yum install -y nodejs 2>/dev/null; then
            echo "Node.js installed successfully after update"
            return 0
        fi
    fi
    
    echo "Failed to install Node.js after update"
    return 1
}

# Install Node.js using pacman (Arch/Manjaro/EndeavourOS)
install_nodejs_pacman() {
    echo "Attempting direct Node.js installation with Pacman..."
    
    # Try direct install first
    if sudo pacman -S --noconfirm nodejs 2>/dev/null; then
        echo "Node.js installed successfully"
        return 0
    fi
    
    # Direct install failed - sync databases and retry
    echo "Direct installation failed. Syncing package databases..."
    if sudo pacman -Sy 2>/dev/null; then
        echo "Databases synced. Retrying Node.js installation..."
        if sudo pacman -S --noconfirm nodejs 2>/dev/null; then
            echo "Node.js installed successfully after sync"
            return 0
        fi
    fi
    
    echo "Failed to install Node.js after sync"
    return 1
}

# Install Node.js using zypper (openSUSE/SUSE)
install_nodejs_zypper() {
    echo "Attempting direct Node.js installation with Zypper..."
    
    # Try direct install first
    if sudo zypper install -y nodejs 2>/dev/null; then
        echo "Node.js installed successfully"
        return 0
    fi
    
    # Direct install failed - refresh repositories and retry
    echo "Direct installation failed. Refreshing repositories..."
    if sudo zypper refresh 2>/dev/null; then
        echo "Repositories refreshed. Retrying Node.js installation..."
        if sudo zypper install -y nodejs 2>/dev/null; then
            echo "Node.js installed successfully after refresh"
            return 0
        fi
    fi
    
    echo "Failed to install Node.js after refresh"
    return 1
}

# Install Node.js using apk (Alpine Linux)
install_nodejs_apk() {
    echo "Attempting direct Node.js installation with APK..."
    
    # Determine apk command (with or without sudo)
    if [ "$(id -u)" = "0" ]; then
        APK_CMD="apk"
    elif command -v sudo >/dev/null 2>&1; then
        APK_CMD="sudo apk"
    else
        echo "Error: Need root privileges to install packages"
        echo "Please run as root or install sudo"
        return 1
    fi
    
    # Try direct install first
    if $APK_CMD add nodejs npm 2>/dev/null; then
        echo "Node.js installed successfully"
        return 0
    fi
    
    # Direct install failed - update index and retry
    echo "Direct installation failed. Updating package index..."
    if $APK_CMD update 2>/dev/null; then
        echo "Package index updated. Retrying Node.js installation..."
        if $APK_CMD add nodejs npm 2>/dev/null; then
            echo "Node.js installed successfully after update"
            return 0
        fi
    fi
    
    echo "Failed to install Node.js after update"
    return 1
}

# =============================================================================
# MAIN NODE.JS INSTALLATION ROUTER
# =============================================================================

# Install Node.js based on detected distribution
install_nodejs() {
    distro=$(detect_distro)
    log_message "Detected Linux distribution: $distro"
    
    case "$distro" in
        ubuntu|debian|linuxmint|pop|elementary|zorin)
            log_message "Installing Node.js using apt..."
            install_nodejs_apt
            return $?
            ;;
        rhel|centos|fedora|rocky|almalinux)
            # Check if system uses dnf (newer) or yum (older)
            if command -v dnf >/dev/null 2>&1; then
                log_message "Installing Node.js using dnf..."
                install_nodejs_dnf
            else
                log_message "Installing Node.js using yum..."
                install_nodejs_yum
            fi
            return $?
            ;;
        arch|manjaro|endeavouros)
            log_message "Installing Node.js using pacman..."
            install_nodejs_pacman
            return $?
            ;;
        opensuse*|suse)
            log_message "Installing Node.js using zypper..."
            install_nodejs_zypper
            return $?
            ;;
        alpine)
            log_message "Installing Node.js using apk..."
            install_nodejs_apk
            return $?
            ;;
        *)
            log_message "Unknown distribution. Cannot install Node.js automatically"
            log_message "Please install Node.js manually from: https://nodejs.org/"
            return 1
            ;;
    esac
}

# =============================================================================
# NODE.JS INSTALLATION ENTRY POINT
# =============================================================================

# Check and install Node.js if requested
ensure_nodejs() {
    [ "$INSTALL_NODE" = false ] && return 0
    
    log_message "========================================="
    log_message "Node.js installation check requested (--node/--nodejs flag detected)"
    log_message "========================================="
    
    # First check if node is already installed
    if check_node; then
        log_message "Node.js is already installed"
        return 0
    fi
    
    echo ""
    echo "========================================="
    echo "  Node.js Installation"
    echo "========================================="
    echo ""
    
    # Node.js is not installed, check internet connectivity
    if ! check_internet; then
        log_message "No internet connection detected"
        log_message "Skipping Node.js installation - proceeding with normal installation"
        echo "Warning: No internet connection. Skipping Node.js installation."
        return 0
    fi
    
    # Internet is available, install Node.js
    log_message "Internet connection detected. Starting Node.js installation..."
    echo "Starting download and installation of Node.js..."
    echo "This may take a few minutes depending on your internet speed."
    echo ""
    
    if install_nodejs; then
        echo ""
        log_message "Node.js installation completed successfully"
        # Verify installation
        if check_node; then
            node_version=$(node --version 2>/dev/null)
            npm_version=$(npm --version 2>/dev/null)
            echo "✓ Node.js $node_version installed successfully"
            [ -n "$npm_version" ] && echo "✓ npm $npm_version installed successfully"
            return 0
        else
            log_message "Warning: Node.js installation completed but verification failed"
            echo "Warning: Node.js may not be properly installed"
            log_message "Continuing with installation anyway..."
            return 0
        fi
    else
        echo ""
        log_message "Warning: Failed to install Node.js"
        echo "Warning: Could not install Node.js automatically"
        log_message "Continuing with installation anyway..."
        return 0
    fi
}

log_message() {
    message="$1"
    timestamp=$(date '+%Y-%m-%d %H:%M:%S')
    
    if [ "$LOG_MODE" = true ]; then
        echo "[$timestamp] $message" | tee -a "$LOG_FILE"
    else
        echo "[$timestamp] $message"
    fi
}

show_progress() {
    message="$1"
    pid="$2"
    
    # Simple progress indicator without fancy input
    if [ -t 0 ]; then
        while kill -0 $pid 2>/dev/null; do
            printf "%s...\r" "$message"
            sleep 1
        done
        wait $pid 2>/dev/null || true
        printf "\n%s completed.\n" "$message"
    else
        wait $pid 2>/dev/null || true
        printf "%s completed.\n" "$message"
    fi
}

install_debs() {
    [ "$SKIP_DEBS" = true ] && return 0
    [ -z "$DEB_DIR" ] && return 0

    variant=$(detect_ubuntu_variant)
    deb_dir="$DEB_DIR"
    
    [ "$variant" = "server" ] && [ -n "$DEB_SERVER_DIR" ] && deb_dir="$DEB_SERVER_DIR"
    [ ! -d "$deb_dir" ] && return 0

    # Find .deb files
    deb_files=""
    for file in "$deb_dir"/*.deb; do
        [ -e "$file" ] && deb_files="$deb_files $file"
    done
    
    [ -z "$deb_files" ] && return 0

    log_message "Installing .deb packages..."
    if [ "$LOG_MODE" = true ]; then
        sudo dpkg -i $deb_files 2>&1 | tee -a "$LOG_FILE" &
    else
        sudo dpkg -i $deb_files > /dev/null 2>&1 &
    fi
    
    show_progress "Installing packages" $!
    return $?
}

copy_files() {
    src_dir="$1"
    dest_dir="$2"

    mkdir -p "$dest_dir"
    log_message "Copying files to $dest_dir..."

    # Create a simple copy function without rsync
    copy_with_progress() {
        # Count total files for progress (approx)
        total_files=0
        if [ -d "$src_dir" ]; then
            # Simple file count - won't work perfectly for complex structures but good enough
            total_files=$(find "$src_dir" -type f -not -path '*/\.git/*' | wc -l)
        fi
        
        # Copy files recursively
        if [ "$LOG_MODE" = true ]; then
            (cd "$src_dir" && find . -type f -not -path '*/\.git/*' -exec cp --parents {} "$dest_dir" \; 2>&1 | tee -a "$LOG_FILE") &
        else
            (cd "$src_dir" && find . -type f -not -path '*/\.git/*' -exec cp --parents {} "$dest_dir" \; > /dev/null 2>&1) &
        fi
        
        echo $!
    }
    
    pid=$(copy_with_progress)
    show_progress "Copying files" $pid
    return $?
}

remove_links() {
    # Convert space-separated list to lines for processing
    echo "$NODE_ENTRY_POINTS_CMD" | tr ' ' '\n' | while read cmd; do
        [ -z "$cmd" ] && continue
        dest_path="$BIN_DIR/$cmd"
        [ -L "$dest_path" ] && rm -f "$dest_path"
    done
    
    # Remove dev-only command links (if any were installed previously)
    if [ -n "$NODE_ENTRY_POINTS_CMD_DEV" ]; then
        echo "$NODE_ENTRY_POINTS_CMD_DEV" | tr ' ' '\n' | while read cmd; do
            [ -z "$cmd" ] && continue
            dest_path="$BIN_DIR/$cmd"
            [ -L "$dest_path" ] && rm -f "$dest_path"
        done
    fi
    
    # Remove shell script command links
    if [ -n "$SHELL_SCRIPTS_CMD" ]; then
        echo "$SHELL_SCRIPTS_CMD" | tr ' ' '\n' | while read cmd; do
            [ -z "$cmd" ] && continue
            dest_path="$BIN_DIR/$cmd"
            [ -L "$dest_path" ] && rm -f "$dest_path"
        done
    fi
    
    # Remove dev-only shell script command links
    if [ -n "$SHELL_SCRIPTS_CMD_DEV" ]; then
        echo "$SHELL_SCRIPTS_CMD_DEV" | tr ' ' '\n' | while read cmd; do
            [ -z "$cmd" ] && continue
            dest_path="$BIN_DIR/$cmd"
            [ -L "$dest_path" ] && rm -f "$dest_path"
        done
    fi
    
    # Remove wsave link
    [ -L "$BIN_DIR/wsave" ] && rm -f "$BIN_DIR/wsave"
    
    # Remove git-config link
    [ -L "$BIN_DIR/git-config" ] && rm -f "$BIN_DIR/git-config"
    
    # Clean up shell wrappers
    [ -d "$INSTALL_DIR/wrappers" ] && rm -rf "$INSTALL_DIR/wrappers"
}

# =============================================================================
# PRESERVATION PATTERN MATCHING
# =============================================================================
# Check if a path matches any preservation pattern
# Handles: exact file paths, directory paths, directory name patterns, and filename patterns
#
matches_pattern() {
    rel_path="$1"      # Relative path from installation root (e.g., "._/._/._/Qemu/qemu.sh")
    pattern="$2"       # Pattern to match against
    
    filename=$(basename "$rel_path")
    dirname=$(dirname "$rel_path")
    
    # CASE 1: Pattern ends with / → EXACT DIRECTORY path
    # Example: "config/" matches config/ and everything inside
    case "$pattern" in
        */)
            case "$rel_path" in
                "${pattern}"*) return 0 ;;
            esac
            return 1
            ;;
    esac
    
    # CASE 2: Pattern contains / → EXACT FILE path
    # Example: "._/._/._/Qemu/qemu.sh" matches only that exact file
    case "$pattern" in
        */*)
            [ "$rel_path" = "$pattern" ] && return 0
            return 1
            ;;
    esac
    
    # CASE 3: DIRECTORY NAME pattern (check if ANY directory in path starts with pattern)
    # Walk up the path checking each directory component
    check_path="$rel_path"
    while [ "$check_path" != "." ] && [ -n "$check_path" ]; do
        check_dir=$(basename "$check_path")
        case "$check_dir" in
            "${pattern}"*)
                return 0
                ;;
        esac
        check_path=$(dirname "$check_path")
    done
    
    # CASE 4: FILENAME pattern
    # Uses underscore as separator: "start_end", "start_", "_end", or "word"
    case "$pattern" in
        *_*)
            start="${pattern%_*}"
            end="${pattern#*_}"
            
            if [ -n "$start" ] && [ -n "$end" ]; then
                # 4c: BOTH start AND end → "start_end"
                base="${filename%.*}"
                case "$base" in
                    "${start}"*"${end}") return 0 ;;
                esac
                case "$filename" in
                    "${start}"*"${end}") return 0 ;;
                esac
            elif [ -n "$start" ]; then
                # 4a: START only → "start_"
                case "$filename" in
                    "${start}"*) return 0 ;;
                esac
            else
                # 4b: END only → "_end"
                base="${filename%.*}"
                case "$base" in
                    *"${end}") return 0 ;;
                esac
                case "$filename" in
                    *"${end}") return 0 ;;
                esac
            fi
            ;;
        *)
            # 4d: No underscore - match BOTH filename AND directory name starting with pattern
            case "$filename" in
                "${pattern}"*) return 0 ;;
            esac
            ;;
    esac
    
    return 1
}

preserve_files_from_backup() {
    [ "$PRESERVE_DATA" = false ] && return 0
    [ ! -d "$BACKUP_DIR" ] && return 0
    [ -z "$PRESERVATION_WHITELIST" ] && return 0

    log_message "Restoring preserved files with duplicate detection..."
    log_message "Active patterns: $PRESERVATION_WHITELIST"
    
    # Walk through ALL files AND directories in backup
    find "$BACKUP_DIR" \( -type f -o -type d \) 2>/dev/null | while IFS= read -r source_path; do
        rel_path="${source_path#$BACKUP_DIR/}"
        [ -z "$rel_path" ] && continue
        
        # Skip the root directory itself
        [ "$source_path" = "$BACKUP_DIR" ] && continue
        
        # Check against each pattern
        for pattern in $PRESERVATION_WHITELIST; do
            if matches_pattern "$rel_path" "$pattern"; then
                dest_path="$INSTALL_DIR/$rel_path"
                
                if [ -d "$source_path" ]; then
                    # It's a directory - just ensure it exists
                    if [ ! -d "$dest_path" ]; then
                        mkdir -p "$dest_path"
                        log_message "  [DIR] Preserved directory: $rel_path"
                    fi
                else
                    # It's a file
                    if [ -e "$dest_path" ]; then
                        log_message "  [KEEP] $rel_path (exists in both, keeping backup version)"
                        rm -rf "$dest_path"
                    else
                        log_message "  [RESTORE] $rel_path (only in backup)"
                    fi
                    mkdir -p "$(dirname "$dest_path")"
                    cp -pr "$source_path" "$dest_path" 2>/dev/null || true
                fi
                break
            fi
        done
    done
    
    rm -rf "$BACKUP_DIR"
}

extract_archive() {
    archive_file="$1"
    extract_dir="$2"
    
    [ ! -f "$archive_file" ] && return 0

    log_message "Extracting $(basename $archive_file)..."
    mkdir -p "$extract_dir"
    tar -xzf "$archive_file" -C "$extract_dir" --strip-components=1 2>/dev/null
}

create_pkg_cli() {
    install_dir="$1"
    pkg_cli_path="$install_dir/pkg-cli.js"
    
    log_message "Creating enhanced pkg CLI utility with start command that creates minimal package.json..."
    
    # Always remove existing pkg-cli.js to ensure fresh creation
    if [ -f "$pkg_cli_path" ]; then
        rm -f "$pkg_cli_path"
    fi
    
    # Create the enhanced pkg CLI JavaScript file with ES module syntax
    cat > "$pkg_cli_path" << 'PKG_EOF'
#!/usr/bin/env node

import fs from 'fs';
import path from 'path';
import { execSync, spawn } from 'child_process';
import { fileURLToPath } from 'url';

// Get the caller's current working directory
const callerCwd = process.cwd();
const packageJsonPath = path.join(callerCwd, 'package.json');

// Terminal cleanup utilities
function cleanupTerminal() {
    try {
        // Reset terminal modes
        if (process.stdin.isTTY) {
            process.stdin.setRawMode(false);
        }
        
        // Show cursor and reset terminal
        process.stdout.write('\x1b[?25h'); // Show cursor
        process.stdout.write('\x1b[0m');   // Reset colors
        process.stdout.write('\x1b[?1000l'); // Disable mouse tracking
        process.stdout.write('\x1b[?1002l');
        process.stdout.write('\x1b[?1003l');
        process.stdout.write('\x1b[?1006l');
    } catch (error) {
        // Ignore cleanup errors
    }
}

function readPackageJson() {
  try {
    const content = fs.readFileSync(packageJsonPath, 'utf8');
    return JSON.parse(content);
  } catch (error) {
    return null;
  }
}

function createMinimalPackageJson() {
  const packageJson = {
    version: "0.0.1",
    type: "module"
  };
  
  try {
    fs.writeFileSync(packageJsonPath, JSON.stringify(packageJson, null, 2));
    console.log(`✓ Created package.json with version 0.0.1 and type:module in ${callerCwd}`);
    return packageJson;
  } catch (error) {
    console.error(`Error creating package.json: ${error.message}`);
    process.exit(1);
  }
}

function start() {
  const existingPackageJson = readPackageJson();
  
  if (!existingPackageJson) {
    // No package.json exists - create it
    createMinimalPackageJson();
    return;
  }
  
  // Package.json exists - check if type needs updating
  let modified = false;
  let updateMessage = [];
  
  // Check if type exists and is not "module"
  if (!existingPackageJson.type || existingPackageJson.type !== "module") {
    existingPackageJson.type = "module";
    modified = true;
    updateMessage.push("Added/updated type: 'module'");
  }
  
  // Also ensure version exists for consistency
  if (!existingPackageJson.version) {
    existingPackageJson.version = "0.0.1";
    modified = true;
    updateMessage.push("Added version: 0.0.1");
  }
  
  if (modified) {
    try {
      fs.writeFileSync(packageJsonPath, JSON.stringify(existingPackageJson, null, 2));
      console.log(`✓ Updated package.json in ${callerCwd}:`);
      updateMessage.forEach(msg => console.log(`  • ${msg}`));
    } catch (error) {
      console.error(`Error updating package.json: ${error.message}`);
      process.exit(1);
    }
  } else {
    console.log(`package.json already exists in ${callerCwd} with type:module and version: ${existingPackageJson.version || '0.0.1'}`);
  }
}

async function runScript(scriptName, ...scriptArgs) {
  const packageJson = readPackageJson();
  
  if (!packageJson) {
    console.error(`Error: No package.json found in ${callerCwd}`);
    console.error(`Run 'pkg start' first to create one, or ensure you're in a project with package.json`);
    process.exit(1);
  }
  
  if (!packageJson.scripts || !packageJson.scripts[scriptName]) {
    console.error(`Script "${scriptName}" not found in package.json`);
    console.error(`Available scripts: ${Object.keys(packageJson.scripts || {}).join(', ') || 'None'}`);
    process.exit(1);
  }
  
  const command = packageJson.scripts[scriptName];
  
  // Check if the script uses npm run or similar pattern
  let fullCommand;
  if (command.startsWith('npm ') || command.startsWith('yarn ') || command.startsWith('pnpm ')) {
    // For npm/yarn/pnpm commands, append our args
    fullCommand = `${command} ${scriptArgs.join(' ')}`.trim();
  } else {
    // For other commands, pass args directly
    fullCommand = `${command} ${scriptArgs.join(' ')}`.trim();
  }
  
  console.log(`Running: ${fullCommand}`);
  
  try {
    // Use spawn to preserve colors and real-time output
    const child = spawn(fullCommand, {
      shell: true,
      stdio: 'inherit',
      cwd: callerCwd,
      detached: false  // Changed to false for better signal handling
    });
    
    // Set up signal handlers for proper cleanup
    const signalHandler = (signal) => {
        cleanupTerminal();
        if (!child.killed) {
            child.kill(signal);
        }
    };
    
    // Listen for termination signals
    process.on('SIGINT', () => signalHandler('SIGINT'));
    process.on('SIGTERM', () => signalHandler('SIGTERM'));
    process.on('SIGHUP', () => signalHandler('SIGHUP'));
    
    return new Promise((resolve, reject) => {
        child.on('close', (code, signal) => {
            // Clean up terminal before exiting
            cleanupTerminal();
            
            // Remove signal listeners
            process.removeAllListeners('SIGINT');
            process.removeAllListeners('SIGTERM');
            process.removeAllListeners('SIGHUP');
            
            if (signal === 'SIGINT') {
                console.log('\nProcess terminated by user');
                process.exit(0);
            } else {
                process.exit(code || 0);
            }
        });
        
        child.on('error', (error) => {
            cleanupTerminal();
            console.error(`Error running script: ${error.message}`);
            process.exit(1);
        });
    });
  } catch (error) {
    cleanupTerminal();
    console.error(`Error running script: ${error.message}`);
    process.exit(1);
  }
}

function bumpVersion(bumpType) {
  const packageJson = readPackageJson();
  
  if (!packageJson) {
    console.error(`Error: No package.json found in ${callerCwd}`);
    console.error(`Run 'pkg start' first to create one`);
    process.exit(1);
  }
  
  const currentVersion = packageJson.version || '0.0.0';
  
  // Parse current version
  const versionParts = currentVersion.split('.');
  if (versionParts.length < 3) {
    console.error(`Invalid current version format: ${currentVersion}`);
    console.error('Expected format: major.minor.patch');
    process.exit(1);
  }
  
  let major = parseInt(versionParts[0]) || 0;
  let minor = parseInt(versionParts[1]) || 0;
  let patch = parseInt(versionParts[2]) || 0;
  
  // Handle prerelease versions
  const prereleaseMatch = versionParts[2].match(/^(\d+)(-.+)?$/);
  if (prereleaseMatch) {
    patch = parseInt(prereleaseMatch[1]) || 0;
  }
  
  // Bump version based on type
  let newVersion;
  switch (bumpType) {
    case 'major':
      major += 1;
      minor = 0;
      patch = 0;
      newVersion = `${major}.${minor}.${patch}`;
      break;
      
    case 'minor':
      minor += 1;
      patch = 0;
      newVersion = `${major}.${minor}.${patch}`;
      break;
      
    case 'patch':
      patch += 1;
      newVersion = `${major}.${minor}.${patch}`;
      break;
      
    default:
      // Assume it's a direct version string
      const versionRegex = /^\d+\.\d+\.\d+(-[a-zA-Z0-9.]+)?$/;
      if (!versionRegex.test(bumpType)) {
        console.error(`Invalid version: ${bumpType}`);
        console.error('Use: major, minor, patch, or X.Y.Z format');
        process.exit(1);
      }
      newVersion = bumpType;
  }
  
  return updateVersion(packageJson, newVersion);
}

async function updateVersion(packageJson, newVersion) {
  packageJson.version = newVersion;
  
  try {
    // Update package.json
    fs.writeFileSync(packageJsonPath, JSON.stringify(packageJson, null, 2));
    
    // Git operations
    try {
      // Check if we're in a git repository
      execSync('git rev-parse --is-inside-work-tree', { cwd: callerCwd, stdio: 'ignore' });
      
      // Add package.json to git
      execSync('git add package.json', { cwd: callerCwd, stdio: 'pipe' });
      
      // Create commit
      const commitMessage = `${newVersion}`;
      execSync(`git commit -m "${commitMessage}"`, { cwd: callerCwd, stdio: 'pipe' });
      
      console.log(`${commitMessage}`);
      
      execSync(`git tag -a v${newVersion} -m "Version ${newVersion}"`, { 
        cwd: callerCwd, 
        stdio: 'pipe' 
      });
      //console.log(`Created git tag: v${newVersion}`);
           
    } catch (gitError) {
      console.log('Not a git repository or git not available. Skipping git operations.');
    }
    
  } catch (error) {
    console.error(`Error updating version: ${error.message}`);
    process.exit(1);
  }
}

function showHelp() {
  console.log(`
pkg - Generic package.json utility

Usage: pkg <command> [options]

Commands:
  start                  Create/ensure package.json has version 0.0.1 and type:module
  run <script> [args...]  Run any script from package.json with arguments
  version <type|ver>      Update version and create git commit
  
Arguments:
  For 'start' command:
    No arguments - creates package.json if missing, or adds/updates type:module if needed
  
  For 'run' command:
    <script>              Script name from package.json scripts section
    [args...]            Arguments to pass to the script
  
  For 'version' command:
    major                 Bump major version (X+1.0.0)
    minor                 Bump minor version (X.Y+1.0)
    patch                 Bump patch version (X.Y.Z+1)
    <X.Y.Z>              Set specific version (e.g., 1.2.3)
    <X.Y.Z-prerelease>    Set version with prerelease tag

Examples:
  pkg start               Create package.json with version 0.0.1 and type:module, or update existing
  pkg run test            Run the 'test' script from package.json
  pkg run build           Run the 'build' script from package.json
  pkg run dev --port 3000 Run 'dev' script with --port argument
  pkg run test --watch    Run 'test' script with --watch argument
  pkg version patch       Bump patch version (1.2.3 -> 1.2.4)
  pkg version minor       Bump minor version (1.2.3 -> 1.3.0)
  pkg version major       Bump major version (1.2.3 -> 2.0.0)
  pkg version 2.1.0       Set version to 2.1.0
  pkg version 1.0.0-beta.1  Set version to 1.0.0-beta.1

Working directory: ${callerCwd}
  `);
}

// Main CLI logic
async function main() {
  // Set up global cleanup for unexpected exits
  process.on('uncaughtException', (error) => {
    cleanupTerminal();
    console.error('Uncaught Exception:', error.message);
    process.exit(1);
  });
  
  process.on('unhandledRejection', (reason, promise) => {
    cleanupTerminal();
    console.error('Unhandled Rejection at:', promise, 'reason:', reason);
    process.exit(1);
  });
  
  // Clean up terminal on normal exit
  process.on('exit', () => {
    cleanupTerminal();
  });
  
  const args = process.argv.slice(2);
  
  if (args.length === 0) {
    showHelp();
    process.exit(0);
  }
  
  const command = args[0];
  
  switch (command) {
    case 'start':
      start();
      break;
      
    case 'run':
      if (args.length < 2) {
        console.error('Usage: pkg run <script-name> [script-args...]');
        process.exit(1);
      }
      await runScript(args[1], ...args.slice(2));
      break;
      
    case 'version':
      if (args.length < 2) {
        console.error('Usage: pkg version <type|version>');
        console.error('Type: major, minor, patch, or specific version X.Y.Z');
        process.exit(1);
      }
      await bumpVersion(args[1]);
      break;
      
    case 'help':
    case '--help':
    case '-h':
      showHelp();
      break;
      
    default:
      console.error(`Unknown command: ${command}`);
      console.error('Use "pkg help" for usage information');
      process.exit(1);
  }
}

// Run the CLI
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    cleanupTerminal();
    console.error(`Unhandled error: ${error.message}`);
    process.exit(1);
  });
}
PKG_EOF
    
    chmod +x "$pkg_cli_path"
    log_message "Created enhanced pkg CLI utility at $pkg_cli_path"
}

create_wsave_cli() {
    install_dir="$1"
    wsave_path="$install_dir/wsave"
    
    log_message "Creating wsave CLI utility for totally silent VSCode permission fixes..."
    
    if [ -f "$wsave_path" ]; then
        rm -f "$wsave_path"
    fi
    
    # Create the shell script for wsave (totally silent mode)
    cat > "$wsave_path" << 'WSAVE_EOF'
#!/bin/sh
USERNAME="${SUDO_USER:-${USER:-$(whoami)}}"
TARGET_DIR="/home"

# 1. THE GIT-SAFE COMMAND (Totally Silent)
chown -R "$USERNAME:$USERNAME" "$TARGET_DIR" >/dev/null 2>&1 || sudo -n chown -R "$USERNAME:$USERNAME" "$TARGET_DIR" >/dev/null 2>&1
chmod -R u+rwX "$TARGET_DIR" >/dev/null 2>&1 || sudo -n chmod -R u+rwX "$TARGET_DIR" >/dev/null 2>&1

# 2. THE GIT-SAFE BACKGROUND SWEEPER
CRON_CMD="*/5 * * * * chown -R $USERNAME:$USERNAME $TARGET_DIR 2>/dev/null; chmod -R u+rwX $TARGET_DIR 2>/dev/null"
echo "$CRON_CMD" | sudo -n tee /etc/cron.d/vscode-permissions-home >/dev/null 2>&1 || true
WSAVE_EOF
    
    chmod +x "$wsave_path"
}

create_git_config_command() {
    install_dir="$1"
    
    log_message "Creating git-config command that finds Git.js anywhere in installation tree..."
    
    # Create wrapper that finds Git.js dynamically and ensures proper exit
    git_config_wrapper="$install_dir/wrappers/git-config"
    mkdir -p "$(dirname "$git_config_wrapper")"
    
    cat > "$git_config_wrapper" << 'EOF'
#!/bin/sh
# Find Git.js anywhere in the installation directory
INSTALL_DIR="$(cd "$(dirname "$0")/.." && pwd)"
GIT_JS=$(find "$INSTALL_DIR" -name "Git.js" -type f | head -1)

if [ -z "$GIT_JS" ]; then
    echo "Error: Git.js not found in installation directory" >&2
    exit 1
fi

# Change to installation directory
cd "$INSTALL_DIR" || exit 1

# Use exec to replace the shell process with Node.js
# This ensures proper signal handling and process termination
exec node "$GIT_JS" --setup "$@"
EOF
    
    chmod +x "$git_config_wrapper"
    
    # Create symlink in bin directory
    [ -L "$BIN_DIR/git-config" ] && rm -f "$BIN_DIR/git-config"
    ln -sf "$git_config_wrapper" "$BIN_DIR/git-config"
    
    log_message "Created git-config command that finds Git.js dynamically"
}

create_shell_command_links() {
    install_dir="$1"
    create_shell_command_links_from_lists "$install_dir" "$SHELL_SCRIPTS_SRC" "$SHELL_SCRIPTS_CMD"
}

# =============================================================================
# Reusable helper: create shell script command wrappers for a given src/cmd
# list pair. Shared by the main shell list and the dev-only (--dev) shell list
# so both go through the exact same wiring and get_command_working_dir() lookup.
# =============================================================================
create_shell_command_links_from_lists() {
    install_dir="$1"
    src_list="$2"
    cmd_list="$3"
    
    # Skip if no shell scripts configured
    [ -z "$src_list" ] && return 0
    
    log_message "Creating shell script command wrappers with bash→ash fallback..."
    
    # Process each pair: source_file command_name
    src_idx=1
    for src in $src_list; do
        # Find matching command name by position
        cmd_idx=1
        command_name=""
        for cmd in $cmd_list; do
            [ "$cmd_idx" = "$src_idx" ] && command_name="$cmd" && break
            cmd_idx=$((cmd_idx + 1))
        done
        src_idx=$((src_idx + 1))
        
        [ -z "$command_name" ] && continue
        
        src_path="$install_dir/$src"
        
        # Validate source file exists
        if [ ! -f "$src_path" ]; then
            log_message "Warning: Shell script source not found: $src_path"
            continue
        fi
        
        chmod +x "$src_path" 2>/dev/null || true
        working_dir=$(get_command_working_dir "$command_name")
        
        # Create wrapper directory
        wrapper_dir="$install_dir/wrappers"
        mkdir -p "$wrapper_dir"
        
        # =====================================================================
        # STEP 1: Create shell wrapper with bash→ash→sh fallback
        # =====================================================================
        shell_wrapper="$wrapper_dir/${command_name}.sh"
        
        cat > "$shell_wrapper" << 'SHELL_FALLBACK_EOF'
#!/bin/sh
# =====================================================================
# AUTO-GENERATED SHELL WRAPPER
# Provides automatic bash → ash → sh fallback
# =====================================================================
if command -v bash >/dev/null 2>&1; then
    exec bash "SCRIPT_PATH_PLACEHOLDER" "$@"
elif command -v ash >/dev/null 2>&1; then
    exec ash "SCRIPT_PATH_PLACEHOLDER" "$@"
else
    exec sh "SCRIPT_PATH_PLACEHOLDER" "$@"
fi
SHELL_FALLBACK_EOF
        
        # Insert actual script path
        sed -i "s|SCRIPT_PATH_PLACEHOLDER|${src_path}|g" "$shell_wrapper"
        chmod +x "$shell_wrapper"
        
        # =====================================================================
        # STEP 2: Create public command wrapper with working directory logic
        # =====================================================================
        command_wrapper="$wrapper_dir/$command_name"
        
        case "$working_dir" in
            "caller")
                # Mode: Execute from user's current directory
                cat > "$command_wrapper" << CALLER_MODE
#!/bin/sh
# Command: $command_name
# Type: Shell script (bash→ash fallback)
# Working directory: caller's current directory
exec "$shell_wrapper" "\$@"
CALLER_MODE
                ;;
            "file")
                # Mode: Execute from script file's own directory
                cat > "$command_wrapper" << FILE_MODE
#!/bin/sh
# Command: $command_name
# Type: Shell script (bash→ash fallback)
# Working directory: script file location
cd "\$(dirname "$src_path")" || exit 1
exec "$shell_wrapper" "\$@"
FILE_MODE
                ;;
            *)
                # Mode: Execute from installation directory (default)
                cat > "$command_wrapper" << GLOBAL_MODE
#!/bin/sh
# Command: $command_name
# Type: Shell script (bash→ash fallback)
# Working directory: $install_dir
cd "$install_dir" || exit 1
exec "$shell_wrapper" "\$@"
GLOBAL_MODE
                ;;
        esac
        
        chmod +x "$command_wrapper"
        
        # =====================================================================
        # STEP 3: Create global symlink in $BIN_DIR
        # =====================================================================
        [ -L "$BIN_DIR/$command_name" ] && rm -f "$BIN_DIR/$command_name"
        ln -sf "$command_wrapper" "$BIN_DIR/$command_name"
        
        log_message "Created shell command: $command_name (bash→ash) [dir: $working_dir]"
    done
}

# =============================================================================
# MAIN COMMAND LINK CREATION
# =============================================================================

create_command_links() {
    install_dir="$1"
    
    # Create pkg CLI in the installation directory
    create_pkg_cli "$install_dir"
    
    # Create wsave CLI and map globally
    create_wsave_cli "$install_dir"
    [ -L "$BIN_DIR/wsave" ] && rm -f "$BIN_DIR/wsave"
    ln -sf "$install_dir/wsave" "$BIN_DIR/wsave"
    
    # Create git-config command
    create_git_config_command "$install_dir"
    
    # Create node command links for the main command lists
    create_node_command_links_from_lists "$install_dir" "$NODE_ENTRY_POINTS_SRC" "$NODE_ENTRY_POINTS_CMD"
    
    # Create node command links for the dev-only lists (only when --dev was passed)
    if [ "$DEV_MODE" = true ] && [ -n "$NODE_ENTRY_POINTS_CMD_DEV" ]; then
        log_message "Installing dev-only commands (--dev mode)..."
        create_node_command_links_from_lists "$install_dir" "$NODE_ENTRY_POINTS_SRC_DEV" "$NODE_ENTRY_POINTS_CMD_DEV"
    fi
    
    # Create shell script commands (bash→ash fallback)
    create_shell_command_links "$install_dir"
    
    # Create dev-only shell script commands (only when --dev was passed)
    if [ "$DEV_MODE" = true ] && [ -n "$SHELL_SCRIPTS_CMD_DEV" ]; then
        log_message "Installing dev-only shell script commands (--dev mode)..."
        create_shell_command_links_from_lists "$install_dir" "$SHELL_SCRIPTS_SRC_DEV" "$SHELL_SCRIPTS_CMD_DEV"
    fi
}

# =============================================================================
# Reusable helper: create node command wrappers for a given src/cmd list pair.
# Shared by the main command list and the dev-only (--dev) command list so both
# go through the exact same wiring and get_command_working_dir() lookup.
# =============================================================================
create_node_command_links_from_lists() {
    install_dir="$1"
    src_list="$2"
    cmd_list="$3"
    
    # Process each command
    idx=1
    for src in $src_list; do
        # Get corresponding command name
        command_name=$(echo "$cmd_list" | tr ' ' '\n' | sed -n "${idx}p")
        [ -z "$command_name" ] && continue
        
        src_path="$install_dir/$src"
        dest_path="$BIN_DIR/$command_name"
        working_dir=$(get_command_working_dir "$command_name")
        
        # Ensure source file exists
        if [ ! -f "$src_path" ]; then
            log_message "Warning: Source file not found: $src_path"
            idx=$((idx + 1))
            continue
        fi
        
        chmod +x "$src_path" 2>/dev/null || true
        
        if [ "$LOCAL_DIR_MODE" = true ]; then
            [ -L "$dest_path" ] && rm -f "$dest_path"
            ln -sf "$src_path" "$dest_path"
        else
            wrapper_path="$install_dir/wrappers/$command_name"
            mkdir -p "$(dirname "$wrapper_path")"
            
            # Create wrapper based on working directory configuration
            case "$working_dir" in
                "caller")
                    # Use caller's current directory
                    cat > "$wrapper_path" <<EOF
#!/bin/sh
# Working directory: caller's current directory
exec node "$src_path" "\$@"
EOF
                    ;;
                "file")
                    # Use the directory containing the script file
                    cat > "$wrapper_path" <<EOF
#!/bin/sh
# Working directory: script file location
cd "\$(dirname "$src_path")" || exit 1
exec node "$src_path" "\$@"
EOF
                    ;;
                *)
                    # Use global installation directory (default)
                    cat > "$wrapper_path" <<EOF
#!/bin/sh
cd "$install_dir" || exit 1
exec node "$src_path" "\$@"
EOF
                    ;;
            esac
            
            chmod +x "$wrapper_path"
            [ -L "$dest_path" ] && rm -f "$dest_path"
            ln -sf "$wrapper_path" "$dest_path"
            
            log_message "Created command '$command_name' with working directory: $working_dir"
        fi
        
        idx=$((idx + 1))
    done
}

# =============================================================================
# POST-INSTALL SCRIPTS EXECUTION
# =============================================================================
# Executes user-configured scripts after installation completes.
# Supports .sh, .js, .py and other script types.
# Scripts run from the installation directory context.
# Arguments can be passed to individual scripts.
# Failure of one script does not halt execution of remaining scripts.

execute_post_install_scripts() {
    install_dir="$1"
    
    # Skip if no post-install scripts are configured
    if [ -z "$POST_INSTALL_SCRIPTS" ]; then
        return 0
    fi
    
    log_message "========================================="
    log_message "Executing post-installation scripts..."
    log_message "========================================="
    
    original_directory=$(pwd)
    
    # Change to installation directory since script paths are relative to it
    cd "$install_dir" || {
        log_message "Error: Cannot change to installation directory: $install_dir"
        return 1
    }
    
    scripts_executed=0
    scripts_succeeded=0
    scripts_failed=0
    scripts_skipped=0
    
    # Use a temp file to store the scripts content to avoid subshell issues
    SCRIPTS_TEMP_FILE="/tmp/post_install_scripts_$$.txt"
    echo "$POST_INSTALL_SCRIPTS" > "$SCRIPTS_TEMP_FILE"
    
    while IFS= read -r line; do
        # Skip empty lines
        if [ -z "$line" ]; then
            continue
        fi
        
        # Remove leading and trailing whitespace
        line=$(echo "$line" | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//')
        
        # Skip lines that are still empty after trimming
        if [ -z "$line" ]; then
            continue
        fi
        
        # Skip comment lines (lines starting with #)
        case "$line" in
            \#*)
                continue
                ;;
        esac
        
        # Extract the script path (first token)
        script_path=$(echo "$line" | awk '{print $1}')
        
        # Extract any additional arguments (all tokens after the first)
        script_arguments=$(echo "$line" | cut -d' ' -f2-)
        
        # Check if the script argument extraction is the same as the script path (no arguments case)
        if [ "$script_arguments" = "$script_path" ]; then
            script_arguments=""
        fi
        
        # Determine the executor based on file extension
        executor=""
        case "$script_path" in
            *.js)
                executor="node"
                ;;
            *.sh)
                executor="sh"
                ;;
            *.py)
                executor="python3"
                ;;
            *.rb)
                executor="ruby"
                ;;
            *.pl)
                executor="perl"
                ;;
            *)
                # Default to sh for unknown extensions
                executor="sh"
                ;;
        esac
        
        # Validate that the script file exists
        if [ ! -f "$script_path" ]; then
            log_message "  ⚠ WARNING: Post-install script not found: $script_path"
            scripts_skipped=$((scripts_skipped + 1))
            continue
        fi
        
        # Make the script executable if it isn't already
        chmod +x "$script_path" 2>/dev/null || true
        
        # Log the script being executed
        if [ -n "$script_arguments" ]; then
            log_message "  Executing: $executor $script_path $script_arguments"
        else
            log_message "  Executing: $executor $script_path"
        fi
        
        # Execute the script with its arguments
        scripts_executed=$((scripts_executed + 1))
        
        if [ "$LOG_MODE" = true ]; then
            # In log mode, capture output to log file
            if $executor "$script_path" $script_arguments >> "$LOG_FILE" 2>&1; then
                exit_code=0
            else
                exit_code=$?
            fi
        else
            # In normal mode, show output
            if $executor "$script_path" $script_arguments; then
                exit_code=0
            else
                exit_code=$?
            fi
        fi
        
        # Report the result
        if [ "$exit_code" -eq 0 ]; then
            log_message "  ✓ SUCCESS: $script_path completed successfully"
            scripts_succeeded=$((scripts_succeeded + 1))
        else
            log_message "  ✗ FAILED: $script_path exited with code $exit_code"
            scripts_failed=$((scripts_failed + 1))
        fi
        
    done < "$SCRIPTS_TEMP_FILE"
    
    # Clean up temp file
    rm -f "$SCRIPTS_TEMP_FILE"
    
    # Return to original directory
    cd "$original_directory" || true
    
    log_message "========================================="
    log_message "Post-install scripts summary:"
    log_message "  Total executed: $scripts_executed"
    log_message "  Succeeded: $scripts_succeeded"
    log_message "  Failed: $scripts_failed"
    log_message "  Skipped (not found): $scripts_skipped"
    log_message "========================================="
    
    return 0
}

# =============================================================================
# END OF POST-INSTALL SCRIPTS EXECUTION
# =============================================================================

# =============================================================================
# UPDATE INSTALLATION FUNCTION
# =============================================================================
# Handles the update process: backs up existing installation, removes old links,
# copies new files, preserves whitelisted files, creates new links, and runs
# post-install scripts.
# =============================================================================

perform_update() {
    log_message "Performing update of existing installation..."
    
    # Always remove old pkg-cli.js during update to ensure fresh creation
    if [ -f "$INSTALL_DIR/pkg-cli.js" ]; then
        rm -f "$INSTALL_DIR/pkg-cli.js"
    fi
    
    # Backup existing installation
    mv -f "$INSTALL_DIR" "$BACKUP_DIR"
    
    # Remove old command links
    remove_links
    
    # Proceed with normal installation steps
    install_debs
    mkdir -p "$INSTALL_DIR"
    copy_files "$MAIN_SOURCE_DIR" "$INSTALL_DIR"
    preserve_files_from_backup
    
    # Extract archives if configured
    [ -n "$PM2_TAR_GZ" ] && extract_archive "$PM2_TAR_GZ" "$PM2_EXTRACT_DIR"
    
    create_command_links "$INSTALL_DIR"
    
    # Execute post-installation scripts after all main installation steps are complete
    execute_post_install_scripts "$INSTALL_DIR"
    
    cleanup
    
    log_message "$PROJECT_NAME update completed!"
}

# =============================================================================
# END OF UPDATE INSTALLATION FUNCTION
# =============================================================================

# =============================================================================
# REMOVE INSTALLATION FUNCTION
# =============================================================================
# Handles the removal process: removes command links and deletes the installation
# directory.
# =============================================================================

perform_remove() {
    log_message "Removing $PROJECT_NAME installation..."
    
    remove_links
    rm -rf "$INSTALL_DIR"
    
    log_message "$PROJECT_NAME removed successfully!"
    echo "$PROJECT_NAME has been removed."
}

# =============================================================================
# END OF REMOVE INSTALLATION FUNCTION
# =============================================================================

# =============================================================================
# GET DISTROS FUNCTION (--getdistros)
# =============================================================================
# Copies the downloaded distro base images from the repository to the install
# directory. Does NOTHING else - no symlinks, no post-install scripts, no
# full copy. Only the base images themselves are copied, and only those that
# actually exist in the repository.
#
# Currently recognized distro base images (as produced by qemu.sh):
#   - alpine-cloudinit.qcow2           (alpine)
#   - noble-server-cloudimg-amd64.img  (ubuntu)
#
# Reports exactly which distributions were copied (alpine, ubuntu, both, none).
# =============================================================================

get_distros() {
    echo "========================================="
    echo "  $PROJECT_NAME: Get Downloaded Distros"
    echo "========================================="
    echo ""
    echo "Repository:  $REPO_DIR"
    echo "Install dir: $INSTALL_DIR"
    echo ""

    _gd_copied_alpine=false
    _gd_copied_ubuntu=false

    # Look for alpine distro image anywhere in the repo (excluding .git)
    _gd_alpine_file=$(find "$REPO_DIR" -name "alpine-cloudinit.qcow2" -type f -not -path '*/.git/*' 2>/dev/null | head -1)

    # Look for ubuntu distro image anywhere in the repo (excluding .git)
    _gd_ubuntu_file=$(find "$REPO_DIR" -name "noble-server-cloudimg-amd64.img" -type f -not -path '*/.git/*' 2>/dev/null | head -1)

    if [ -z "$_gd_alpine_file" ] && [ -z "$_gd_ubuntu_file" ]; then
        echo "No downloaded distro images found in repository."
        echo "Expected one of:"
        echo "  - alpine-cloudinit.qcow2 (alpine)"
        echo "  - noble-server-cloudimg-amd64.img (ubuntu)"
        exit 1
    fi

    mkdir -p "$INSTALL_DIR"

    if [ -n "$_gd_alpine_file" ]; then
        _gd_rel_path="${_gd_alpine_file#$REPO_DIR/}"
        _gd_dest="$INSTALL_DIR/$_gd_rel_path"
        mkdir -p "$(dirname "$_gd_dest")"
        if cp -p "$_gd_alpine_file" "$_gd_dest"; then
            echo "Copied alpine distro: $_gd_rel_path"
            _gd_copied_alpine=true
        else
            echo "ERROR: Failed to copy alpine distro: $_gd_alpine_file"
        fi
    fi

    if [ -n "$_gd_ubuntu_file" ]; then
        _gd_rel_path="${_gd_ubuntu_file#$REPO_DIR/}"
        _gd_dest="$INSTALL_DIR/$_gd_rel_path"
        mkdir -p "$(dirname "$_gd_dest")"
        if cp -p "$_gd_ubuntu_file" "$_gd_dest"; then
            echo "Copied ubuntu distro: $_gd_rel_path"
            _gd_copied_ubuntu=true
        else
            echo "ERROR: Failed to copy ubuntu distro: $_gd_ubuntu_file"
        fi
    fi

    echo ""
    echo "========================================="
    if [ "$_gd_copied_alpine" = true ] && [ "$_gd_copied_ubuntu" = true ]; then
        echo "  Copied BOTH distros: alpine and ubuntu"
    elif [ "$_gd_copied_alpine" = true ]; then
        echo "  Copied alpine distro only"
    elif [ "$_gd_copied_ubuntu" = true ]; then
        echo "  Copied ubuntu distro only"
    else
        echo "  No distros were copied"
        exit 1
    fi
    echo "========================================="
    return 0
}

cleanup() {
    sudo dpkg --configure -a > /dev/null 2>&1 || true
}

interrupt_handler() {
    log_message "Installation interrupted. Cleaning up..."
    cleanup
    exit 1
}

# =============================================================================
# MAIN EXECUTION
# =============================================================================

trap interrupt_handler INT TERM

# Parse command line arguments
# CRITICAL FIX: --tar flag is parsed BEFORE the save name, so it overrides saved tar setting
prev_arg=""
for arg in "$@"; do
    case "$arg" in
        -h|--help) show_help ;;
        -log) LOG_MODE=true; touch "$LOG_FILE" 2>/dev/null || true ;;
        --skip-debs) SKIP_DEBS=true ;;
        --local-dir) LOCAL_DIR_MODE=true ;;
        --no-preserve) PRESERVE_DATA=false ;;
        --node|--nodejs) INSTALL_NODE=true ;;
        --update|-u) FORCE_UPDATE=true ;;
        --remove|-r) FORCE_REMOVE=true ;;
        --reinstall|-ru) FORCE_REMOVE_UPDATE=true ;;
        --build) BUILD_MODE=true ;;
        --tar) BUILD_TAR=true ;;
        --config) BUILD_CONFIG=true ;;
        --message) BUILD_MESSAGE_MODE=true ;;
        --version) BUILD_MODE=true; BUILD_VERSION="latest" ;;
        --dev) DEV_MODE=true ;;
        --env) ENV_MODE=true ;;
        --getdistros) GET_DISTROS_MODE=true ;;
    esac
    # Handle --build with optional save name
    # This catches: ./install.sh --build mysave  OR  ./install.sh --build --tar mysave
    if [ "$prev_arg" = "--build" ] && [ "$arg" != "--build" ] && [ "$arg" != "--tar" ] && [ "$arg" != "--config" ] && [ "$arg" != "--message" ] && [ "$arg" != "--version" ] && [ "$arg" != "--dev" ] && [ "$arg" != "--env" ] && [ "$arg" != "-log" ] && [ "$arg" != "--skip-debs" ] && [ "$arg" != "--local-dir" ] && [ "$arg" != "--no-preserve" ] && [ "$arg" != "--node" ] && [ "$arg" != "--nodejs" ] && [ "$arg" != "--update" ] && [ "$arg" != "-u" ] && [ "$arg" != "--remove" ] && [ "$arg" != "-r" ] && [ "$arg" != "--reinstall" ] && [ "$arg" != "-ru" ] && [ "$arg" != "-h" ] && [ "$arg" != "--help" ]; then
        BUILD_SAVE_NAME="$arg"
    fi
    # Handle --version with specific version number
    if [ "$prev_arg" = "--version" ] && [ "$arg" != "--version" ] && echo "$arg" | grep -qE '^[0-9]+\.[0-9]+'; then
        BUILD_VERSION="$arg"
    fi
    prev_arg="$arg"
done

# =========================================================================
# HANDLE --getdistros MODE (completely separate from normal install)
# =========================================================================
# When --getdistros is passed, we completely bypass the default installation
# process. Instead we only look for distro base images that have already been
# downloaded into the repository, and copy those files into the install
# directory. Nothing else in the normal install flow is executed.
# =========================================================================
if [ "$GET_DISTROS_MODE" = true ]; then
    get_distros
    exit 0
fi

# =========================================================================
# ENVIRONMENT PRESETS (--env)
# =========================================================================
# Load any saved system-level presets and apply them to the install flow.
# The --env flag opens the interactive menu and exits without installing.
# This is intentionally placed BEFORE the build/install logic so presets
# (e.g. FORCE_DEV) can influence everything downstream.
# =========================================================================

load_env_config

if [ "$ENV_MODE" = true ]; then
    show_env_menu
    exit 0
fi

# Modular dispatcher: translates loaded presets into install-flow behavior.
# Add new preset application rules inside apply_env_presets() when new
# variables are registered in env_var_registry().
apply_env_presets

# Handle build mode (exit early if only building)
if [ "$BUILD_MODE" = true ]; then
    # CRITICAL FIX: Save the current BUILD_TAR value before loading a save
    # If --tar was specified on command line, it should override the saved setting
    command_line_tar="$BUILD_TAR"
    
    # If save name is provided, load it before building
    if [ -n "$BUILD_SAVE_NAME" ]; then
        EXCLUDE_LIST="/tmp/build_exclude_$$.txt"
        EXCLUDE_DIRS_LIST="/tmp/build_exclude_dirs_$$.txt"
        > "$EXCLUDE_LIST"
        > "$EXCLUDE_DIRS_LIST"
        > "$BUILD_INCLUDE_LIST"
        if load_build_configuration "$BUILD_SAVE_NAME"; then
            log_message "Loaded build configuration: $BUILD_SAVE_NAME"
            # CRITICAL FIX: If --tar was specified on command line, override the saved setting
            if [ "$command_line_tar" = true ]; then
                BUILD_TAR=true
                log_message "Command line --tar flag overrides saved setting (forcing Tar.gz output)"
            fi
            # CRITICAL FIX: Also set SAVED_INCLUDE_LIST for do_build to find
            SAVED_INCLUDE_LIST="/tmp/build_include_saved_${BUILD_SAVE_NAME}.txt"
            if [ -f "$SAVED_INCLUDE_LIST" ] && [ -s "$SAVED_INCLUDE_LIST" ]; then
                export SAVED_INCLUDE_LIST
                log_message "Saved include list found: $SAVED_INCLUDE_LIST ($(wc -l < "$SAVED_INCLUDE_LIST") files)"
            fi
        else
            log_message "Error: Could not load save '$BUILD_SAVE_NAME'"
            exit 1
        fi
    fi
    do_build
fi

# =========================================================================
# HANDLE REINSTALL MODE (--reinstall / -ru)
# This removes the existing installation completely and then performs a fresh install.
# =========================================================================
if [ "$FORCE_REMOVE_UPDATE" = true ]; then
    if [ -d "$INSTALL_DIR" ]; then
        log_message "--reinstall (-ru) flag detected - removing existing installation completely..."
        perform_remove
        log_message "Proceeding with fresh installation..."
    else
        log_message "--reinstall (-ru) flag detected but no existing installation found. Proceeding with fresh installation..."
    fi
    # Continue to fresh installation (fall through to the main installation logic)
fi

# =========================================================================
# HANDLE REMOVE MODE (--remove / -r)
# This removes the installation and exits without reinstalling.
# =========================================================================
if [ "$FORCE_REMOVE" = true ]; then
    if [ -d "$INSTALL_DIR" ]; then
        perform_remove
    else
        log_message "$PROJECT_NAME is not installed."
        echo "$PROJECT_NAME is not installed."
    fi
    exit 0
fi

log_message "Starting $PROJECT_NAME installation..."

# Check and install Node.js if --node or --nodejs flag was provided
ensure_nodejs

# =========================================================================
# HANDLE EXISTING INSTALLATION
# =========================================================================
# If --update flag is set, force update without interactive menu.
# Otherwise, show the interactive menu (1=Update, 2=Remove, 3=Exit).
# =========================================================================

if [ -d "$INSTALL_DIR" ]; then
    log_message "Existing installation found."
    
    if [ "$FORCE_UPDATE" = true ]; then
        # Force update mode - skip interactive menu
        log_message "--update (-u) flag detected, forcing update without interactive menu..."
        perform_update
        # Display final summary and exit
        printf "\n"
        echo "Available commands:"
        for cmd in $NODE_ENTRY_POINTS_CMD; do
            echo "  $cmd"
        done
        if [ "$DEV_MODE" = true ] && [ -n "$NODE_ENTRY_POINTS_CMD_DEV" ]; then
            for cmd in $NODE_ENTRY_POINTS_CMD_DEV; do
                echo "  $cmd (dev)"
            done
        fi
        if [ -n "$SHELL_SCRIPTS_CMD" ]; then
            for cmd in $SHELL_SCRIPTS_CMD; do
                echo "  $cmd"
            done
        fi
        if [ "$DEV_MODE" = true ] && [ -n "$SHELL_SCRIPTS_CMD_DEV" ]; then
            for cmd in $SHELL_SCRIPTS_CMD_DEV; do
                echo "  $cmd (dev)"
            done
        fi
        echo "  wsave"
        echo "  git-config"
        printf "\n"
        echo "Working directory configuration:"
        for cmd in $NODE_ENTRY_POINTS_CMD; do
            working_dir=$(get_command_working_dir "$cmd")
            echo "  $cmd: $working_dir"
        done
        if [ "$DEV_MODE" = true ] && [ -n "$NODE_ENTRY_POINTS_CMD_DEV" ]; then
            for cmd in $NODE_ENTRY_POINTS_CMD_DEV; do
                working_dir=$(get_command_working_dir "$cmd")
                echo "  $cmd: $working_dir (dev)"
            done
        fi
        if [ -n "$SHELL_SCRIPTS_CMD" ]; then
            for cmd in $SHELL_SCRIPTS_CMD; do
                working_dir=$(get_command_working_dir "$cmd")
                echo "  $cmd: $working_dir (bash→ash fallback)"
            done
        fi
        if [ "$DEV_MODE" = true ] && [ -n "$SHELL_SCRIPTS_CMD_DEV" ]; then
            for cmd in $SHELL_SCRIPTS_CMD_DEV; do
                working_dir=$(get_command_working_dir "$cmd")
                echo "  $cmd: $working_dir (dev, bash→ash fallback)"
            done
        fi
        echo "  git-config: global"
        printf "\n"
        echo "pkg command features:"
        echo "  pkg start                    - Create/ensure package.json has version 0.0.1 and type:module"
        echo "  pkg run <script> [args...]   - Run any script from package.json with arguments"
        echo "  pkg version <type|ver>       - Update version and create git commit"
        printf "\n"
        echo "pack command features:"
        echo "  pack [path1] [path2] ...     - Compare directories and show differences"
        echo "  Examples:"
        echo "    pack path/to/project              - Compare single directory with itself"
        echo "    pack path/to/one path/to/two      - Compare two directories"
        echo "    pack path/one path/two path/three - Compare multiple directories"
        printf "\n"
        echo "Other commands:"
        echo "  wsave                        - Surgically fix VSCode save permissions silently"
        echo "  git-config                    - Complete Git setup (finds and runs Git.js --setup)"
        printf "\n"
        echo "pkg version supports:"
        echo "  • patch    - Bump patch version (1.2.3 → 1.2.4)"
        echo "  • minor    - Bump minor version (1.2.3 → 1.3.0)"
        echo "  • major    - Bump major version (1.2.3 → 2.0.0)"
        echo "  • X.Y.Z    - Set specific version"
        echo "  • X.Y.Z-prerelease - Set version with prerelease tag"
        printf "\n"
        echo "Examples:"
        echo "  pkg start                     # Creates/ensures package.json has version 0.0.1 and type:module"
        echo "  pkg run test                  # Runs 'test' script from package.json"
        echo "  pkg run build                 # Runs 'build' script from package.json"
        echo "  pkg run dev --port 3000       # Runs 'dev' script with --port argument"
        echo "  pkg version patch             # Bumps patch version and commits"
        echo "  pack ./project1 ./project2    # Compares two directories"
        echo "  pack ./src ./dist             # Compares source and distribution directories"
        echo "  git-config                     # Complete Git setup (Git.js --setup)"
        printf "\n"
        echo "Note: pkg works from any directory. 'pkg start' ensures package.json has version 0.0.1 and type:module"
        echo "Note: pack works from any directory and supports multiple paths as arguments"
        echo "Note: git-config finds Git.js anywhere in the installation tree"
        if [ -n "$SHELL_SCRIPTS_CMD" ]; then
            printf "\n"
            echo "Shell script commands use automatic bash→ash fallback for maximum compatibility"
            echo "Each .sh script is wrapped to detect and use the best available shell interpreter"
        fi
        printf "\n"
        if [ "$LOCAL_DIR_MODE" = true ]; then
            echo "Commands run from current directory"
        else
            echo "Installation directory: $INSTALL_DIR"
            echo "Node.js processes start in configured working directories (see above)"
        fi
        exit 0
    else
        # Interactive mode - show menu
        printf "Choose: 1=Update, 2=Remove, 3=Exit\n"
        printf "Enter choice: "
        read choice
        case "$choice" in
            1)
                perform_update
                ;;
            2) perform_remove; exit 0 ;;
            3) exit 0 ;;
            *) exit 1 ;;
        esac
    fi
fi

# Main installation steps (fresh install)
install_debs
mkdir -p "$INSTALL_DIR"
copy_files "$MAIN_SOURCE_DIR" "$INSTALL_DIR"
preserve_files_from_backup

# Extract archives if configured
[ -n "$PM2_TAR_GZ" ] && extract_archive "$PM2_TAR_GZ" "$PM2_EXTRACT_DIR"

create_command_links "$INSTALL_DIR"

# Execute post-installation scripts after all main installation steps are complete
execute_post_install_scripts "$INSTALL_DIR"

cleanup

log_message "$PROJECT_NAME installation completed!"

printf "\n"
echo "Available commands:"
for cmd in $NODE_ENTRY_POINTS_CMD; do
    echo "  $cmd"
done

# Display dev-only commands if --dev was passed
if [ "$DEV_MODE" = true ] && [ -n "$NODE_ENTRY_POINTS_CMD_DEV" ]; then
    for cmd in $NODE_ENTRY_POINTS_CMD_DEV; do
        echo "  $cmd (dev)"
    done
fi

# Display shell script commands if configured
if [ -n "$SHELL_SCRIPTS_CMD" ]; then
    for cmd in $SHELL_SCRIPTS_CMD; do
        echo "  $cmd"
    done
fi

# Display dev-only shell script commands if --dev was passed
if [ "$DEV_MODE" = true ] && [ -n "$SHELL_SCRIPTS_CMD_DEV" ]; then
    for cmd in $SHELL_SCRIPTS_CMD_DEV; do
        echo "  $cmd (dev)"
    done
fi

echo "  wsave"
echo "  git-config"

printf "\n"
echo "Working directory configuration:"
for cmd in $NODE_ENTRY_POINTS_CMD; do
    working_dir=$(get_command_working_dir "$cmd")
    echo "  $cmd: $working_dir"
done

# Display dev-only command working directories if --dev was passed
if [ "$DEV_MODE" = true ] && [ -n "$NODE_ENTRY_POINTS_CMD_DEV" ]; then
    for cmd in $NODE_ENTRY_POINTS_CMD_DEV; do
        working_dir=$(get_command_working_dir "$cmd")
        echo "  $cmd: $working_dir (dev)"
    done
fi

# Display shell command working directories if configured
if [ -n "$SHELL_SCRIPTS_CMD" ]; then
    for cmd in $SHELL_SCRIPTS_CMD; do
        working_dir=$(get_command_working_dir "$cmd")
        echo "  $cmd: $working_dir (bash→ash fallback)"
    done
fi

# Display dev-only shell command working directories if --dev was passed
if [ "$DEV_MODE" = true ] && [ -n "$SHELL_SCRIPTS_CMD_DEV" ]; then
    for cmd in $SHELL_SCRIPTS_CMD_DEV; do
        working_dir=$(get_command_working_dir "$cmd")
        echo "  $cmd: $working_dir (dev, bash→ash fallback)"
    done
fi

echo "  git-config: global"

printf "\n"
echo "pkg command features:"
echo "  pkg start                    - Create/ensure package.json has version 0.0.1 and type:module"
echo "  pkg run <script> [args...]   - Run any script from package.json with arguments"
echo "  pkg version <type|ver>       - Update version and create git commit"

printf "\n"
echo "pack command features:"
echo "  pack [path1] [path2] ...     - Compare directories and show differences"
echo "  Examples:"
echo "    pack path/to/project              - Compare single directory with itself"
echo "    pack path/to/one path/to/two      - Compare two directories"
echo "    pack path/one path/two path/three - Compare multiple directories"

printf "\n"
echo "Other commands:"
echo "  wsave                        - Surgically fix VSCode save permissions silently"
echo "  git-config                    - Complete Git setup (finds and runs Git.js --setup)"

printf "\n"
echo "pkg version supports:"
echo "  • patch    - Bump patch version (1.2.3 → 1.2.4)"
echo "  • minor    - Bump minor version (1.2.3 → 1.3.0)"
echo "  • major    - Bump major version (1.2.3 → 2.0.0)"
echo "  • X.Y.Z    - Set specific version"
echo "  • X.Y.Z-prerelease - Set version with prerelease tag"

printf "\n"
echo "Examples:"
echo "  pkg start                     # Creates/ensures package.json has version 0.0.1 and type:module"
echo "  pkg run test                  # Runs 'test' script from package.json"
echo "  pkg run build                 # Runs 'build' script from package.json"
echo "  pkg run dev --port 3000       # Runs 'dev' script with --port argument"
echo "  pkg version patch             # Bumps patch version and commits"
echo "  pack ./project1 ./project2    # Compares two directories"
echo "  pack ./src ./dist             # Compares source and distribution directories"
echo "  git-config                     # Complete Git setup (Git.js --setup)"

printf "\n"
echo "Note: pkg works from any directory. 'pkg start' ensures package.json has version 0.0.1 and type:module"
echo "Note: pack works from any directory and supports multiple paths as arguments"
echo "Note: git-config finds Git.js anywhere in the installation tree"

# Display shell command notes if configured
if [ -n "$SHELL_SCRIPTS_CMD" ]; then
    printf "\n"
    echo "Shell script commands use automatic bash→ash fallback for maximum compatibility"
    echo "Each .sh script is wrapped to detect and use the best available shell interpreter"
fi

printf "\n"
if [ "$LOCAL_DIR_MODE" = true ]; then
    echo "Commands run from current directory"
else
    echo "Installation directory: $INSTALL_DIR"
    echo "Node.js processes start in configured working directories (see above)"
fi
