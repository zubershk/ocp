//go:build windows

package services

import (
	"fmt"

	"github.com/tarm/serial"
)

func sendSerial(data []byte, port string) error {
	c := &serial.Config{Name: port, Baud: 9600}
	s, err := serial.OpenPort(c)
	if err != nil {
		return fmt.Errorf("failed to open serial port %s: %w", port, err)
	}
	defer s.Close()
	_, err = s.Write(data)
	if err != nil {
		return fmt.Errorf("failed to write to serial port %s: %w", port, err)
	}
	return nil
}
