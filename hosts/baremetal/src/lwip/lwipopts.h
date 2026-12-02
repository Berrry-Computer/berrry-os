/* lwIP options for the bare-x86 kernel (vendor/lwip, 2.2.1).
 *
 * NO_SYS=1: no threads, no tcpip thread, no sockets or netconn. The raw
 * API is driven from the kernel's main loop (net.zig): NIC RX ->
 * ethernet_input, sys_check_timeouts every pass. Nothing calls into lwIP
 * from an IRQ, so SYS_LIGHTWEIGHT_PROT is off.
 *
 * Memory comes from the kernel heap (malloc), not lwIP's static pools.
 * IPv4 only: DHCP, DNS, ARP, ICMP (answers ping), UDP, TCP. */
#ifndef BERRRY_LWIPOPTS_H
#define BERRRY_LWIPOPTS_H

#define NO_SYS                      1
#define SYS_LIGHTWEIGHT_PROT        0
#define LWIP_SOCKET                 0
#define LWIP_NETCONN                0
#define LWIP_TCPIP_CORE_LOCKING     0

#define MEM_LIBC_MALLOC             1
#define MEMP_MEM_MALLOC             1
#define MEM_ALIGNMENT               4

#define LWIP_IPV4                   1
#define LWIP_IPV6                   0
#define LWIP_ARP                    1
#define LWIP_ETHERNET               1
#define LWIP_ICMP                   1
#define LWIP_RAW                    0
#define LWIP_UDP                    1
#define LWIP_TCP                    1
#define LWIP_DHCP                   1
/* No address-conflict probing: it holds the lease back 4-8 s (RFC 5227
 * probe + announce waits). A user-mode NAT or a home LAN DHCP server does
 * not hand out a taken address in practice. */
#define LWIP_DHCP_DOES_ACD_CHECK    0
#define LWIP_ACD                    0
#define LWIP_AUTOIP                 0
#define LWIP_IGMP                   0
#define LWIP_DNS                    1
#define DNS_MAX_SERVERS             2
#define DNS_TABLE_SIZE              8
#define IP_REASSEMBLY               1
#define IP_FRAG                     0

#define LWIP_NETIF_STATUS_CALLBACK  1
#define LWIP_NETIF_LINK_CALLBACK    0
#define LWIP_NETIF_HOSTNAME         1

/* TCP: the NE2000's receive ring holds 58 pages (14.8 KB, 9 full
 * frames), so the advertised window stays below that: a peer that fills
 * the window cannot overrun the ring between two main-loop passes. */
#define TCP_MSS                     1460
#define TCP_WND                     (8 * TCP_MSS)
#define TCP_SND_BUF                 (4 * TCP_MSS)
#define TCP_SND_QUEUELEN            16
#define MEMP_NUM_TCP_PCB            16
#define MEMP_NUM_TCP_SEG            32
#define PBUF_POOL_SIZE              32
#define PBUF_POOL_BUFSIZE           1536
#define LWIP_TCP_KEEPALIVE          0
#define TCP_LISTEN_BACKLOG          0

#define LWIP_STATS                  0
#define LWIP_CHECKSUM_CTRL_PER_NETIF 0

/* Randomness: the kernel entropy pool (net.zig: bm_lwip_rand, from
 * BerrryIo randomSecure). Used for DHCP xids, DNS ids and source ports,
 * ephemeral ports and TCP initial sequence numbers. */
#include <stdint.h>
uint32_t bm_lwip_rand(void);
#define LWIP_RAND()                 bm_lwip_rand()
#define LWIP_HOOK_TCP_ISN(local_ip, local_port, remote_ip, remote_port) bm_lwip_rand()

#endif
