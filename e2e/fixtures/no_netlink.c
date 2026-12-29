// LD_PRELOAD shim that fails NETLINK_ROUTE sockets with EAFNOSUPPORT. Chromium's Linux
// AddressTrackerLinux then takes its "assume always online" path instead of watching the
// host's network interfaces, so another container adding or removing a Docker bridge or
// veth cannot abort in-flight browser requests with net::ERR_NETWORK_CHANGED.
//
// playwright.config.ts builds this into node_modules/.cache and injects it into the
// browser process env only, so Node and server child processes keep their netlink sockets.

#define _GNU_SOURCE

#include <dlfcn.h>
#include <errno.h>
#include <linux/netlink.h>
#include <stddef.h>
#include <sys/socket.h>

int socket(int domain, int type, int protocol) {
  if (domain == AF_NETLINK && protocol == NETLINK_ROUTE) {
    errno = EAFNOSUPPORT;
    return -1;
  }
  static int (*real_socket)(int, int, int) = NULL;
  if (!real_socket) {
    real_socket = dlsym(RTLD_NEXT, "socket");
  }
  return real_socket(domain, type, protocol);
}
