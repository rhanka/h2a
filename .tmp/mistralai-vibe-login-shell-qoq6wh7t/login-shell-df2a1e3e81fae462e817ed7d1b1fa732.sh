shopt -s expand_aliases
__systemd_osc_context_common () 
{ 
    if [ -f /etc/machine-id ]; then
        printf ";machineid=%.36s" "$(< /etc/machine-id)";
    fi;
    __systemd_osc_context_escape ";user=%.255s" "$USER";
    __systemd_osc_context_escape ";hostname=%.255s" "$HOSTNAME";
    printf ";bootid=%.36s;pid=%.20s" "$(< /proc/sys/kernel/random/boot_id)" "$$";
    __systemd_osc_context_escape ";cwd=%.255s" "$PWD"
}
__systemd_osc_context_escape () 
{ 
    local systemd_format="$1";
    local systemd_value="$2";
    systemd_value="${systemd_value//\\/\\x5c}";
    systemd_value="${systemd_value//;/\\x3b}";
    systemd_value="${systemd_value//[[:cntrl:]]/⍰}";
    printf "$systemd_format" "$systemd_value"
}
__systemd_osc_context_precmdline () 
{ 
    local systemd_exitstatus="$?" systemd_signal;
    if [ -n "${systemd_osc_context_cmd_id:-}" ]; then
        if [ "$systemd_exitstatus" -gt 128 ] && systemd_signal=$(kill -l "$systemd_exitstatus" 2>&-); then
            printf "\033]3008;end=%.64s;exit=failure;status=%d;signal=SIG%s\033\\" "$systemd_osc_context_cmd_id" "$systemd_exitstatus" "$systemd_signal";
        else
            if [ "$systemd_exitstatus" -ne 0 ]; then
                printf "\033]3008;end=%.64s;exit=failure;status=%d\033\\" "$systemd_osc_context_cmd_id" "$systemd_exitstatus";
            else
                printf "\033]3008;end=%.64s;exit=success\033\\" "$systemd_osc_context_cmd_id";
            fi;
        fi;
    fi;
    if [ -z "${systemd_osc_context_shell_id:-}" ]; then
        read -r systemd_osc_context_shell_id < /proc/sys/kernel/random/uuid;
    fi;
    printf "\033]3008;start=%.64s;type=shell%s\033\\" "$systemd_osc_context_shell_id" "$(__systemd_osc_context_common)";
    read -r systemd_osc_context_cmd_id < /proc/sys/kernel/random/uuid
}
__systemd_osc_context_ps0 () 
{ 
    [ -n "${systemd_osc_context_cmd_id:-}" ] || return;
    printf "\033]3008;start=%.64s;type=command%s\033\\" "$systemd_osc_context_cmd_id" "$(__systemd_osc_context_common)"
}
logger_debug () 
{ 
    if [ -n "$IM_CONFIG_VERBOSE" ]; then
        eval "$LOGGER \"$1\"";
    fi
}
logger_info () 
{ 
    eval "$LOGGER \"$1\""
}
set_val () 
{ 
    MATCH="^$1=[\"']?[-a-zA-Z:_,][-a-zA-Z:_,]*.[\"']?\$";
    eval "$(grep -e "$MATCH" $IM_CONFIG_DEFAULT | head -1)";
    logger_debug "Set $(grep -e "$MATCH" $IM_CONFIG_DEFAULT | head -1)"
}
