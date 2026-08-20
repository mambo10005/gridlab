function mpc = missingbus
mpc.version = '2';
mpc.baseMVA = 100;
mpc.gen = [
	1	0	0	10	-10	1.0	100	1	50	0	0	0	0	0	0	0	0	0	0	0	0;
];
mpc.branch = [
	1	2	0.01	0.05	0	0	0	0	0	0	1	-360	360;
];
