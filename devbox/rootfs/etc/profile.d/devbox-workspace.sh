case $- in
    *i*) if [ "$PWD" = "$HOME" ] || [ "$PWD" = /root ]; then cd /workspace || true; fi ;;
esac
